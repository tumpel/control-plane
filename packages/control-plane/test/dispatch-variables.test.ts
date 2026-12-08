import assert from "node:assert/strict";
import { test } from "node:test";
import type { SecretMember } from "@tumpel/api/credentials";
import { dispatchVariables, expiredCredential, harnessCredentialOf } from "../src/harness-credentials.ts";

const claudeCode = {
  credentialChoice: "CatalogOrder" as const,
  credentials: [
    {
      provider: "Anthropic" as const,
      kind: "ApiKey" as const,
      variable: "ANTHROPIC_API_KEY",
      fixed: [],
      arguments: [],
      costBasis: "Billed" as const,
      modelSupport: { kind: "ProviderChecked" as const },
    },
    {
      provider: "Anthropic" as const,
      kind: "SubscriptionToken" as const,
      variable: "CLAUDE_CODE_OAUTH_TOKEN",
      fixed: [],
      arguments: [],
      costBasis: "NotBilled" as const,
      modelSupport: { kind: "ProviderChecked" as const },
    },
    {
      provider: "OpenRouter" as const,
      kind: "ApiKey" as const,
      variable: "ANTHROPIC_AUTH_TOKEN",
      fixed: [{ name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api" }],
      arguments: [],
      costBasis: "Billed" as const,
      modelSupport: { kind: "ProviderChecked" as const },
    },
  ],
};
const codex = {
  credentialChoice: "CatalogOrder" as const,
  credentials: [
    {
      provider: "OpenAi" as const,
      kind: "ApiKey" as const,
      variable: "OPENAI_API_KEY",
      fixed: [],
      arguments: [],
      costBasis: "Billed" as const,
      modelSupport: { kind: "ProviderChecked" as const },
    },
  ],
};
const openCode = {
  credentialChoice: "ModelProvider" as const,
  credentials: [
    {
      provider: "OpenRouter" as const,
      kind: "ApiKey" as const,
      variable: "OPENROUTER_API_KEY",
      fixed: [],
      arguments: [],
      costBasis: "Billed" as const,
      modelSupport: { kind: "ProviderChecked" as const },
    },
    {
      provider: "Anthropic" as const,
      kind: "ApiKey" as const,
      variable: "ANTHROPIC_API_KEY",
      fixed: [],
      arguments: [],
      costBasis: "Billed" as const,
      modelSupport: { kind: "ProviderChecked" as const },
    },
    {
      provider: "OpenAi" as const,
      kind: "ApiKey" as const,
      variable: "OPENAI_API_KEY",
      fixed: [],
      arguments: [],
      costBasis: "Billed" as const,
      modelSupport: { kind: "ProviderChecked" as const },
    },
  ],
};
const MODEL = "claude-sonnet";
const NOW = Date.parse("2026-11-14T12:00:00+00:00");

const token = (expiresAt: string): SecretMember => ({
  kind: "SubscriptionToken",
  name: "ANTHROPIC",
  provider: "Anthropic",
  expiresAt,
  value: "oauth-token",
});
const apiKey: SecretMember = { kind: "ApiKey", name: "ANTHROPIC", provider: "Anthropic", value: "sk-ant" };
const openAi: SecretMember = { kind: "ApiKey", name: "OPENAI", provider: "OpenAi", value: "sk-openai" };
const github: SecretMember = { kind: "Variable", name: "GITHUB_TOKEN", value: "ghp" };

const dispatch = (
  entry: Parameters<typeof dispatchVariables>[0],
  members: SecretMember[],
  model: string,
  now: number,
) => {
  const match = harnessCredentialOf(entry, members, model);
  return (
    expiredCredential(match?.member, now) ?? { kind: "Ready" as const, ...dispatchVariables(entry, members, match) }
  );
};

test("the credential's kind picks the variable the harness reads, and every other member keeps its name", () => {
  assert.deepEqual(dispatch(claudeCode, [apiKey, github], MODEL, NOW), {
    kind: "Ready",
    variables: [
      { name: "ANTHROPIC_API_KEY", value: "sk-ant" },
      { name: "GITHUB_TOKEN", value: "ghp" },
    ],
    arguments: [],
  });
  assert.deepEqual(dispatch(claudeCode, [token("2026-11-15T00:00:00+01:00"), openAi], MODEL, NOW), {
    kind: "Ready",
    variables: [
      { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "oauth-token" },
      { name: "OPENAI", value: "sk-openai" },
    ],
    arguments: [],
  });
  assert.deepEqual(dispatch(codex, [apiKey, openAi], MODEL, NOW), {
    kind: "Ready",
    variables: [
      { name: "OPENAI_API_KEY", value: "sk-openai" },
      { name: "ANTHROPIC", value: "sk-ant" },
    ],
    arguments: [],
  });
});

test("a login file reaches the box as a file at its catalog path, never as a variable, whatever its expiry", () => {
  const signedIn = {
    credentialChoice: "CatalogOrder" as const,
    credentials: [
      {
        provider: "OpenAi" as const,
        kind: "CredentialFile" as const,
        variable: "CODEX_AUTH_JSON",
        path: ".codex/auth.json",
        fixed: [],
        arguments: ["-c", 'cli_auth_credentials_store="file"'],
        costBasis: "NotBilled" as const,
        modelSupport: { kind: "ProviderChecked" as const },
      },
      ...codex.credentials,
    ],
  };
  const file: SecretMember = {
    kind: "CredentialFile",
    name: "CODEX_AUTH_JSON",
    provider: "OpenAi",
    expiresAt: "2026-11-14T11:00:00+00:00",
    value: '{"tokens":{}}',
  };
  assert.deepEqual(dispatch(signedIn, [file, github], MODEL, NOW), {
    kind: "Ready",
    variables: [{ name: "GITHUB_TOKEN", value: "ghp" }],
    arguments: ["-c", 'cli_auth_credentials_store="file"'],
    credentialFile: { path: ".codex/auth.json", value: '{"tokens":{}}' },
  });
});

test("a subscription token at or past its expiry refuses the dispatch by name", () => {
  assert.deepEqual(dispatch(claudeCode, [token("2026-11-14T13:00:00+01:00"), github], MODEL, NOW), {
    kind: "Expired",
    name: "ANTHROPIC",
    expiresAt: "2026-11-14T13:00:00+01:00",
  });
  assert.equal(dispatch(claudeCode, [token("2026-11-14T13:00:01+01:00")], MODEL, NOW).kind, "Ready");
});

test("a set without a matching credential dispatches each member under its own name", () => {
  assert.deepEqual(dispatch(codex, [apiKey, github], MODEL, NOW), {
    kind: "Ready",
    variables: [
      { name: apiKey.name, value: apiKey.value },
      { name: github.name, value: github.value },
    ],
    arguments: [],
  });
});

test("a variable named for the first catalog credential takes precedence", () => {
  const openRouter: SecretMember = { kind: "ApiKey", name: "API_KEY", provider: "OpenRouter", value: "sk-or" };
  const stray: SecretMember = { kind: "Variable", name: "ANTHROPIC_API_KEY", value: "stale" };
  assert.deepEqual(dispatch(claudeCode, [openRouter, stray, github], MODEL, NOW), {
    kind: "Ready",
    variables: [
      { name: "ANTHROPIC_API_KEY", value: "stale" },
      { name: "API_KEY", value: "sk-or" },
      { name: "GITHUB_TOKEN", value: "ghp" },
    ],
    arguments: [],
  });
  assert.deepEqual(dispatch(claudeCode, [openRouter, apiKey], MODEL, NOW), {
    kind: "Ready",
    variables: [
      { name: "ANTHROPIC_API_KEY", value: "sk-ant" },
      { name: "API_KEY", value: "sk-or" },
    ],
    arguments: [],
  });
});

test("the selected credential supplies its fixed environment", () => {
  const openRouter: SecretMember = { kind: "Variable", name: "ANTHROPIC_AUTH_TOKEN", value: "sk-or" };
  const baseUrl: SecretMember = { kind: "Variable", name: "ANTHROPIC_BASE_URL", value: "https://elsewhere.example" };
  assert.deepEqual(dispatch(claudeCode, [baseUrl, openRouter, github], MODEL, NOW), {
    kind: "Ready",
    variables: [
      { name: "ANTHROPIC_AUTH_TOKEN", value: "sk-or" },
      { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api" },
      { name: "GITHUB_TOKEN", value: "ghp" },
    ],
    arguments: [],
  });
});

test("a harness that speaks several providers takes the credential of the provider the model names", () => {
  const openRouter: SecretMember = { kind: "ApiKey", name: "OPENROUTER", provider: "OpenRouter", value: "sk-or" };
  const held = [openRouter, apiKey, openAi, github];
  const first = (model: string) => {
    const ready = dispatch(openCode, held, model, NOW);
    return ready.kind === "Ready" ? ready.variables[0] : ready;
  };
  assert.deepEqual(first("anthropic/claude-sonnet"), { name: "ANTHROPIC_API_KEY", value: "sk-ant" });
  assert.deepEqual(first("openai/gpt-5"), { name: "OPENAI_API_KEY", value: "sk-openai" });
  assert.deepEqual(first("moonshotai/kimi-k2"), { name: "OPENROUTER_API_KEY", value: "sk-or" });
  assert.deepEqual(dispatch(openCode, [apiKey, github], "openai/gpt-5", NOW), {
    kind: "Ready",
    variables: [
      { name: apiKey.name, value: apiKey.value },
      { name: github.name, value: github.value },
    ],
    arguments: [],
  });
});
