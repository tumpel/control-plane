import { execFileSync, spawnSync } from "node:child_process";
import { createPublicKey, randomUUID } from "node:crypto";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { deployedProtocolBreaks } from "./dashboard-protocol.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CONTROL_PLANE = join(ROOT, "packages", "control-plane");
const DASHBOARD = join(ROOT, "packages", "dashboard-site");
const SUPERVISOR_API = join(ROOT, "packages", "supervisor-api");
const STAGE = process.env.TUMPEL_STAGE ?? "dev";
const BUILDER_BUCKET = "tumpel-builder-secrets";
const HANDOFF_OBJECT = `infra-outputs-${STAGE}.json`;
const PLACEHOLDER_DATABASE_ID = "00000000-0000-0000-0000-000000000000";

const die = (message) => {
  throw new Error(`Deploy failed. ${message}`);
};

const [databaseId, dashboardCheckout] = process.argv.slice(2);
if (!z.uuid().safeParse(databaseId).success || !dashboardCheckout)
  die("Run npm run deploy -- <D1 database id> <dashboard checkout>.");
const dashboardSource = resolve(dashboardCheckout);
const token = process.env.CLOUDFLARE_TOFU_TOKEN || die("Set CLOUDFLARE_TOFU_TOKEN to the deploy token.");
const accountId = process.env.TUMPEL_ACCOUNT_ID || die("Set TUMPEL_ACCOUNT_ID to the Cloudflare account ID.");
const wranglerEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("WRANGLER_CI_"))),
  CLOUDFLARE_API_TOKEN: token,
  CLOUDFLARE_ACCOUNT_ID: accountId,
};

const run = (command, args, cwd, env = process.env) => {
  const result = spawnSync(command, args, {
    cwd,
    env,
    stdio: ["ignore", "inherit", "inherit"],
    timeout: 600_000,
  });
  if (result.error) die(`${command} ${args[0]} failed. ${result.error.message}`);
  if (result.status !== 0) die(`${command} ${args[0]} failed with ${result.signal ?? `exit code ${result.status}`}.`);
};
const wrangler = (cwd, args) =>
  run(join(ROOT, "node_modules", ".bin", "wrangler"), [...args, "--env", STAGE], cwd, wranglerEnv);
const commitAt = (cwd) => execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8", timeout: 30_000 }).trim();
const controlPlaneCommit = commitAt(ROOT);
const dashboardCommit = commitAt(dashboardSource);

const path = `/accounts/${accountId}/r2/buckets/${BUILDER_BUCKET}/objects/${encodeURIComponent(HANDOFF_OBJECT)}`;
const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
  headers: { authorization: `Bearer ${token}` },
  signal: AbortSignal.timeout(30_000),
});
if (response.status === 404)
  die(`${BUILDER_BUCKET} holds no ${HANDOFF_OBJECT}. Apply the ${STAGE} infrastructure first.`);
if (!response.ok)
  die(`Reading ${HANDOFF_OBJECT} returned ${response.status}. Check the token's Workers R2 Storage access.`);
const handoff = z
  .object({
    d1_database_id: z.uuid(),
    hostname: z.hostname(),
    dashboard_hostname: z.hostname(),
    issuer_hostname: z.hostname(),
    access_issuer: z.url(),
    access_aud: z.string().min(1),
    proof_common_name: z.string().min(1),
    vapid_public_key: z.string().min(1),
  })
  .parse(await response.json());
if (handoff.d1_database_id !== databaseId)
  die(`The ${STAGE} infrastructure names D1 database ${handoff.d1_database_id}. Pass that database ID to deploy.`);
const vapidJwk = createPublicKey(handoff.vapid_public_key).export({ format: "jwk" });
const vapidPublicKey = Buffer.concat([
  Buffer.from([4]),
  Buffer.from(vapidJwk.x, "base64url"),
  Buffer.from(vapidJwk.y, "base64url"),
]).toString("base64url");
const apiOrigin = `https://${handoff.hostname}`;
const dashboardOrigin = `https://${handoff.dashboard_hostname}`;

run("npm", ["ci", "--no-audit", "--no-fund"], dashboardSource);
const { dashboard, served, breaks } = deployedProtocolBreaks(ROOT, dashboardSource);
if (breaks.length > 0)
  die(
    `Dashboard ${dashboardCommit} on protocol ${dashboard} cannot read control plane ${controlPlaneCommit} on protocol ${served}. Pin a compatible dashboard first.\n${breaks.join("\n")}`,
  );
console.log(`Dashboard ${dashboardCommit} reads the control plane's protocol ${served}.`);
run("npm", ["run", "build"], dashboardSource);

const queuesUrl = `https://api.cloudflare.com/client/v4/accounts/${accountId}/queues`;
const queues = async (query, init = {}) => {
  const answer = await fetch(`${queuesUrl}${query}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!answer.ok)
    die(`${init.method ?? "GET"} queues${query} returned ${answer.status}. Check the token's Queues Write access.`);
  return answer.json();
};
for (const work of ["work", "calls"]) {
  for (const queue_name of [`tumpel-${work}-${STAGE}-dlq`, `tumpel-${work}-${STAGE}`]) {
    const { result } = await queues(`?name=${queue_name}`);
    if (result.some((queue) => queue.queue_name === queue_name)) continue;
    await queues("", { method: "POST", body: JSON.stringify({ queue_name }) });
    console.log(`Created queue ${queue_name}.`);
  }
}

const config = join(CONTROL_PLANE, `wrangler.deploy-${randomUUID()}.jsonc`);
writeFileSync(
  config,
  readFileSync(join(CONTROL_PLANE, "wrangler.jsonc"), "utf8").replaceAll(PLACEHOLDER_DATABASE_ID, databaseId),
  { flag: "wx" },
);
try {
  wrangler(DASHBOARD, [
    "deploy",
    "--assets",
    join(dashboardSource, "packages", "dashboard", "dist"),
    "--var",
    `API_ORIGIN:${apiOrigin}`,
  ]);
  wrangler(CONTROL_PLANE, ["d1", "migrations", "apply", "DB", "--remote", "--config", config]);
  const dashboardRedirects = JSON.stringify([`${dashboardOrigin}/auth/callback`]);
  wrangler(CONTROL_PLANE, [
    "d1",
    "execute",
    "DB",
    "--remote",
    "--yes",
    "--config",
    config,
    "--command",
    `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at, first_party) VALUES ('tumpel-dashboard', 'the tumpel dashboard', '${dashboardRedirects}', ${Date.now()}, 1) ON CONFLICT (client_id) DO UPDATE SET client_name = excluded.client_name, redirect_uris = excluded.redirect_uris, first_party = 1`,
  ]);
  wrangler(CONTROL_PLANE, [
    "deploy",
    "--config",
    config,
    "--var",
    `ACCESS_ISSUER:${handoff.access_issuer}`,
    "--var",
    `ACCESS_AUD:${handoff.access_aud}`,
    "--var",
    `ACCESS_PROOF_COMMON_NAME:${handoff.proof_common_name}`,
    "--var",
    `ISSUER_HOSTNAME:${handoff.issuer_hostname}`,
    "--var",
    `DASHBOARD_ORIGIN:${dashboardOrigin}`,
    "--var",
    `API_ORIGIN:${apiOrigin}`,
    "--var",
    `VAPID_PUBLIC_KEY:${vapidPublicKey}`,
    "--var",
    `VAPID_SUBJECT:${apiOrigin}`,
    "--var",
    `DEPLOYED_COMMIT:${controlPlaneCommit}`,
  ]);
} finally {
  unlinkSync(config);
}
wrangler(SUPERVISOR_API, ["deploy"]);
wrangler(join(ROOT, "packages", "work"), ["deploy"]);
console.log(`Deployed ${apiOrigin} and ${dashboardOrigin}.`);
