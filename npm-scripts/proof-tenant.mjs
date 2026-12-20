import { randomBytes } from "node:crypto";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { githubToken, loadCredential as loadSubscription } from "./credentials.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PERSONAS = join(ROOT, "doc", "personas");
const VIBE_CONFIG = join("vibe", "config.toml");

export const INLINE_CAP = 65_536;

export const loadCredential = (die) => loadSubscription("TUMPEL_PROOF_CREDENTIAL", die);

export const proofTenantFile = (stage, proofModelHost) => {
  const dir = join(ROOT, ".tmp", `proof-tenant-${stage}`);
  rmSync(dir, { recursive: true, force: true });
  cpSync(PERSONAS, dir, { recursive: true });
  const template = readFileSync(join(PERSONAS, VIBE_CONFIG), "utf8");
  writeFileSync(join(dir, VIBE_CONFIG), template.replaceAll("{{PROOF_MODEL_HOST}}", proofModelHost));
  return join(dir, "proof-tenant.json");
};

export const proofTenantApply = (file, credential, die) => {
  const proofModelKey = `proof-model-${randomBytes(16).toString("hex")}`;
  const refusedKey = `proof-invalid-${randomBytes(16).toString("hex")}`;
  return {
    args: ["config", "apply", file],
    env: {
      PROOF_CLAUDE_CODE_OAUTH_TOKEN: credential.token,
      PROOF_CLAUDE_CODE_OAUTH_TOKEN_EXPIRES_AT: credential.expiresAt,
      PROOF_REFUSED_KEY: refusedKey,
      PROOF_MISTRAL_API_KEY: proofModelKey,
      PROOF_GITHUB_TOKEN: githubToken(die),
    },
    proofModelKey,
    refusedKey,
  };
};

export const proofTenantPlan = (file, credential) => ({
  args: ["config", "plan", file],
  env: {
    PROOF_CLAUDE_CODE_OAUTH_TOKEN: "",
    PROOF_CLAUDE_CODE_OAUTH_TOKEN_EXPIRES_AT: credential.expiresAt,
    PROOF_REFUSED_KEY: "",
    PROOF_MISTRAL_API_KEY: "",
    PROOF_GITHUB_TOKEN: "",
  },
});
