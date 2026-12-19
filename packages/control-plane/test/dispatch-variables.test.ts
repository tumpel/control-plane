import assert from "node:assert/strict";
import { test } from "node:test";
import type { SecretMember } from "@tumpel/api/credentials";
import { dispatchVariables } from "../src/harness-credentials.ts";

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

test("a typed credential with a custom name uses the catalog variable", () => {
  assert.deepEqual(dispatchVariables(claudeCode, [apiKey, github], MODEL, NOW), {
    kind: "Ready",
    memberName: apiKey.name,
    variables: [
      { name: "ANTHROPIC_API_KEY", value: "sk-ant" },
      { name: "GITHUB_TOKEN", value: "ghp" },
    ],
    arguments: [],
  });
  assert.deepEqual(dispatchVariables(claudeCode, [token("2026-11-15T00:00:00+01:00"), openAi], MODEL, NOW), {
    kind: "Ready",
    memberName: "ANTHROPIC",
    variables: [
      { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "oauth-token" },
      { name: "OPENAI", value: "sk-openai" },
    ],
    arguments: [],
  });
  assert.deepEqual(dispatchVariables(codex, [apiKey, openAi], MODEL, NOW), {
    kind: "Ready",
    memberName: openAi.name,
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
  assert.deepEqual(dispatchVariables(signedIn, [file, github], MODEL, NOW), {
    kind: "Ready",
    memberName: file.name,
    variables: [{ name: "GITHUB_TOKEN", value: "ghp" }],
    arguments: ["-c", 'cli_auth_credentials_store="file"'],
    credentialFile: { path: ".codex/auth.json", value: '{"tokens":{}}' },
  });
  assert.deepEqual(
    dispatchVariables(signedIn, [{ kind: "Variable", name: file.name, value: file.value }], MODEL, NOW),
    {
      kind: "Ready",
      memberName: file.name,
      variables: [],
      arguments: ["-c", 'cli_auth_credentials_store="file"'],
      credentialFile: { path: ".codex/auth.json", value: file.value },
    },
  );
  assert.deepEqual(
    dispatchVariables(
      signedIn,
      [{ kind: "Variable", name: "GEMINI_OAUTH_CREDS_JSON", value: "old-gemini-login" }, openAi],
      MODEL,
      NOW,
    ),
    {
      kind: "Ready",
      memberName: openAi.name,
      variables: [{ name: "OPENAI_API_KEY", value: openAi.value }],
      arguments: [],
    },
  );
  const otherFile = { ...file, name: "OTHER_LOGIN" };
  assert.deepEqual(dispatchVariables(signedIn, [otherFile, github], MODEL, NOW), {
    kind: "Ready",
    variables: [{ name: "GITHUB_TOKEN", value: "ghp" }],
    arguments: [],
  });
  assert.deepEqual(dispatchVariables(signedIn, [otherFile, openAi], MODEL, NOW), {
    kind: "Ready",
    memberName: openAi.name,
    variables: [{ name: "OPENAI_API_KEY", value: openAi.value }],
    arguments: [],
  });
});

test("an expired selected subscription token refuses dispatch", () => {
  assert.deepEqual(dispatchVariables(claudeCode, [token("2026-11-14T13:00:00+01:00"), github], MODEL, NOW), {
    kind: "Expired",
    name: "ANTHROPIC",
    expiresAt: "2026-11-14T13:00:00+01:00",
  });
  assert.equal(dispatchVariables(claudeCode, [token("2026-11-14T13:00:01+01:00")], MODEL, NOW).kind, "Ready");
});

test("a set without a matching credential dispatches each member under its own name", () => {
  assert.deepEqual(dispatchVariables(codex, [apiKey, github], MODEL, NOW), {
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
  assert.deepEqual(dispatchVariables(claudeCode, [openRouter, stray, github], MODEL, NOW), {
    kind: "Ready",
    memberName: stray.name,
    variables: [
      { name: "ANTHROPIC_API_KEY", value: "stale" },
      { name: "API_KEY", value: "sk-or" },
      { name: "GITHUB_TOKEN", value: "ghp" },
    ],
    arguments: [],
  });
  assert.deepEqual(dispatchVariables(claudeCode, [openRouter, apiKey], MODEL, NOW), {
    kind: "Ready",
    memberName: apiKey.name,
    variables: [
      { name: "ANTHROPIC_API_KEY", value: "sk-ant" },
      { name: "API_KEY", value: "sk-or" },
    ],
    arguments: [],
  });
});

test("the selected credential supplies its fixed environment, not secret, and every member stays secret", () => {
  const openRouter: SecretMember = { kind: "Variable", name: "ANTHROPIC_AUTH_TOKEN", value: "sk-or" };
  const baseUrl: SecretMember = { kind: "Variable", name: "ANTHROPIC_BASE_URL", value: "https://elsewhere.example" };
  assert.deepEqual(dispatchVariables(claudeCode, [baseUrl, openRouter, github], MODEL, NOW), {
    kind: "Ready",
    memberName: openRouter.name,
    variables: [
      { name: "ANTHROPIC_AUTH_TOKEN", value: "sk-or" },
      { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", secret: false },
      { name: "GITHUB_TOKEN", value: "ghp" },
    ],
    arguments: [],
  });
});

test("a harness that speaks several providers takes the credential of the provider the model names", () => {
  const openRouter: SecretMember = { kind: "ApiKey", name: "OPENROUTER", provider: "OpenRouter", value: "sk-or" };
  const held = [openRouter, apiKey, openAi, github];
  for (const [model, name, value] of [
    ["anthropic/claude-sonnet", "ANTHROPIC_API_KEY", "sk-ant"],
    ["openai/gpt-5", "OPENAI_API_KEY", "sk-openai"],
    ["moonshotai/kimi-k2", "OPENROUTER_API_KEY", "sk-or"],
  ] as const) {
    const dispatched = dispatchVariables(openCode, held, model, NOW);
    assert.equal(dispatched.kind, "Ready");
    assert.deepEqual(dispatched.variables[0], { name, value });
  }
  assert.deepEqual(dispatchVariables(openCode, [apiKey, github], "openai/gpt-5", NOW), {
    kind: "Ready",
    variables: [
      { name: apiKey.name, value: apiKey.value },
      { name: github.name, value: github.value },
    ],
    arguments: [],
  });
});
