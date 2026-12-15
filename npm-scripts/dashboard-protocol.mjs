import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REF = "#/components/schemas/";

const resolved = (spec, schema) => {
  let nullable = schema.nullable === true;
  let node = schema;
  while (node.$ref !== undefined || node.allOf !== undefined) {
    node = node.$ref !== undefined ? spec.components.schemas[node.$ref.slice(REF.length)] : node.allOf[0];
    nullable ||= node.nullable === true;
  }
  return { node, nullable };
};

const schemaBreaks = (pinned, served, pinnedSchema, servedSchema, at, seen) => {
  const before = resolved(pinned, pinnedSchema);
  const after = resolved(served, servedSchema);
  const where = at === "" ? "the body" : at;
  if (after.nullable && !before.nullable) return [`${where} may now be null`];
  if (seen.get(before.node)?.has(after.node)) return [];
  seen.set(before.node, (seen.get(before.node) ?? new Set()).add(after.node));
  if (before.node.type !== after.node.type)
    return [`${where} changed type from ${before.node.type} to ${after.node.type}`];
  const field = (name) => (at === "" ? name : `${at}.${name}`);
  const variants = before.node.oneOf ?? before.node.anyOf;
  if (variants !== undefined) {
    const servedVariants = after.node.oneOf ?? after.node.anyOf ?? [];
    const mapping = before.node.discriminator?.mapping;
    const tag = before.node.discriminator?.propertyName;
    if (mapping !== undefined && after.node.discriminator?.propertyName !== tag)
      return [`${where} lost its discriminator ${tag}`];
    if (mapping !== undefined)
      return Object.entries(mapping)
        .filter(([key]) => after.node.discriminator?.mapping?.[key] !== undefined)
        .flatMap(([key, ref]) =>
          schemaBreaks(
            pinned,
            served,
            { $ref: ref },
            { $ref: after.node.discriminator.mapping[key] },
            `${at}(${key})`,
            seen,
          ),
        );
    return servedVariants
      .filter((member) =>
        variants.every((known) => schemaBreaks(pinned, served, known, member, at, new Map()).length > 0),
      )
      .map(() => `${where} has a union member the pinned union lacks`);
  }
  if (before.node.items !== undefined)
    return schemaBreaks(pinned, served, before.node.items, after.node.items, `${at}[]`, seen);
  const required = after.node.required ?? [];
  const properties = after.node.properties ?? {};
  const values = before.node.additionalProperties;
  return [
    ...Object.keys(before.node.properties ?? {})
      .filter((name) => properties[name] === undefined)
      .map((name) => `${field(name)} removed`),
    ...(before.node.required ?? [])
      .filter((name) => properties[name] !== undefined && !required.includes(name))
      .map((name) => `${field(name)} no longer required`),
    ...Object.entries(before.node.properties ?? {})
      .filter(([name]) => properties[name] !== undefined)
      .flatMap(([name, schema]) => schemaBreaks(pinned, served, schema, properties[name], field(name), seen)),
    ...(typeof values === "object"
      ? schemaBreaks(
          pinned,
          served,
          values,
          typeof after.node.additionalProperties === "object" ? after.node.additionalProperties : {},
          field("*"),
          seen,
        )
      : []),
  ];
};

export const protocolBreaks = (pinned, served) =>
  Object.entries(pinned.paths).flatMap(([path, methods]) =>
    Object.entries(methods).flatMap(([method, operation]) => {
      const name = `${method.toUpperCase()} ${path}`;
      const counterpart = served.paths[path]?.[method];
      if (counterpart === undefined) return [`${name}: operation removed`];
      return Object.entries(operation.responses).flatMap(([status, response]) => {
        const answer = counterpart.responses[status];
        const success = status.startsWith("2");
        if (answer === undefined) return success ? [`${name} ${status}: response removed`] : [];
        return Object.entries(response.content ?? {})
          .flatMap(([type, { schema }]) => {
            const body = answer.content?.[type];
            if (body === undefined) return success ? [`${type} body removed`] : [];
            return schemaBreaks(pinned, served, schema, body.schema, "", new Map());
          })
          .map((change) => `${name} ${status}: ${change}`);
      });
    }),
  );

export const aliasMismatch = (dashboard, alias) => {
  const manifest = dashboard.devDependencies["@tumpel/openapi"];
  if (manifest === alias) return undefined;
  return `::error::Dashboard ${dashboard.version} was built on ${manifest}, but packages/dashboard-site pins dashboard-openapi to ${alias}. Set dashboard-openapi to ${manifest} and run npm install.`;
};

const DEPLOY_PINS = "https://raw.githubusercontent.com/tumpel/deploy/main/release-pins.json";

const download = async (url, transport) => {
  const response = await transport(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok)
    throw new Error(`GET ${url} answered ${response.status}; restore the pinned dashboard source before deploying.`);
  return Buffer.from(await response.arrayBuffer());
};

const archiveJson = (bytes, path) =>
  JSON.parse(
    execFileSync("tar", ["-xzO", path], { input: bytes, encoding: "utf8", maxBuffer: 20 * 1024 * 1024 }),
  );

export const verifiedProtocolArchive = (bytes, locked) => {
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  if (integrity !== locked.integrity)
    throw new Error(
      `Dashboard protocol ${locked.resolved} differs from the dashboard lock; publish matching bytes and update the pin.`,
    );
  const manifest = archiveJson(bytes, "package/package.json");
  if (manifest.version !== locked.version)
    throw new Error(
      `Dashboard protocol ${locked.resolved} contains ${manifest.version}, but the dashboard lock names ${locked.version}; publish the locked release.`,
    );
  return archiveJson(bytes, "package/openapi.json");
};

export const deployedDashboard = async (transport = fetch) => {
  const pins = JSON.parse((await download(DEPLOY_PINS, transport)).toString("utf8"));
  const sha = pins.dashboard;
  if (!/^[0-9a-f]{40}$/.test(sha))
    throw new Error("tumpel/deploy release-pins.json has no dashboard commit; pin the deployed dashboard source.");
  const archive = await download(`https://github.com/tumpel/dashboard/archive/${sha}.tar.gz`, transport);
  const root = `dashboard-${sha}`;
  const dashboard = archiveJson(archive, `${root}/packages/dashboard/package.json`);
  const lock = archiveJson(archive, `${root}/package-lock.json`);
  const locked = lock.packages?.["node_modules/@tumpel/openapi"];
  if (
    typeof locked?.resolved !== "string" ||
    typeof locked.version !== "string" ||
    typeof locked.integrity !== "string" ||
    dashboard.devDependencies?.["@tumpel/openapi"] !== locked.resolved
  )
    throw new Error(
      `Dashboard ${sha} does not lock the protocol its manifest names; publish a dashboard with a consistent lock.`,
    );
  const spec = verifiedProtocolArchive(await download(locked.resolved, transport), locked);
  return { sha, version: locked.version, spec };
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const read = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));
  const dashboard = read("node_modules/@tumpel/dashboard/package.json");
  const mismatch = aliasMismatch(
    dashboard,
    read("packages/dashboard-site/package.json").devDependencies["dashboard-openapi"],
  );
  if (mismatch !== undefined) {
    console.log(mismatch);
    process.exit(1);
  }
  const pinned = read("node_modules/dashboard-openapi/package.json").version;
  const served = read("node_modules/@tumpel/openapi/package.json").version;
  const servedSpec = read("node_modules/@tumpel/openapi/openapi.json");
  const breaks = protocolBreaks(read("node_modules/dashboard-openapi/openapi.json"), servedSpec);
  for (const change of breaks)
    console.log(
      `::error::Dashboard ${dashboard.version} reads protocol ${pinned} and cannot read the served ${served}: ${change}. Ship a dashboard that reads it and pin it first.`,
    );
  if (breaks.length > 0) process.exit(1);
  console.log(`Dashboard ${dashboard.version} reads every response of protocol ${served}.`);

  const deployed = await deployedDashboard();
  const deployedBreaks = protocolBreaks(deployed.spec, servedSpec);
  for (const change of deployedBreaks)
    console.log(
      `::error::Deployed dashboard ${deployed.sha} reads protocol ${deployed.version} and cannot read the served ${served}: ${change}. Ship a dashboard that reads it and pin it first.`,
    );
  if (deployedBreaks.length > 0) process.exit(1);
  console.log(`Deployed dashboard ${deployed.sha} reads every response of protocol ${served}.`);
}
