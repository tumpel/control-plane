import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

register("./scenarios/harness/hooks.mjs", import.meta.url);

type Checked = { ok: true } | { ok: false; status: number; problem: unknown };

interface Sessions {
  checkStart: (check: {
    personaId: string;
    pins: readonly { harness: string; harnessVersion: string }[];
    union: unknown;
    model: string | null;
    operation: string;
    now: number;
  }) => Checked;
  personaStartCheck: (checked: Checked) => unknown;
}

const { checkStart, personaStartCheck }: Sessions = await import(new URL("../src/sessions.ts", import.meta.url).href);

const NOW = Date.parse("2026-12-21T12:00:00Z");

const persona = {
  personaId: "persona-1",
  tenantId: "tenant-1",
  name: "builder",
  harness: "ClaudeCode" as const,
  secretSetId: "set-1",
  secretSetIds: ["set-1"],
  connectorIds: [],
  toolIds: [],
  boxRetention: "Auto" as const,
  tumpelMcp: true,
  files: [],
  createdAt: 0,
  updatedAt: 0,
};

const tokenUntil = (expiresAt: string) => ({
  kind: "Resolved",
  persona,
  names: ["claude"],
  members: [
    { kind: "SubscriptionToken", name: "CLAUDE_CODE_OAUTH_TOKEN", provider: "Anthropic", expiresAt, updatedAt: 0 },
  ],
});

test("an expired subscription token is refused with the problem a session start returns", () => {
  const union = tokenUntil("2026-12-20T12:00:00Z");
  const started = checkStart({
    personaId: "persona-1",
    pins: [],
    union,
    model: "claude-opus-5-5",
    operation: "sessions.start",
    now: NOW,
  });
  assert.ok(!started.ok);
  assert.equal(started.status, 422);

  const checked = personaStartCheck(
    checkStart({ personaId: "persona-1", pins: [], union, model: null, operation: "personas.startCheck", now: NOW }),
  );

  assert.deepEqual(checked, { result: { kind: "Refused", problem: started.problem } });
});

test("a valid subscription token is ready until it expires", () => {
  const checked = personaStartCheck(
    checkStart({
      personaId: "persona-1",
      pins: [],
      union: tokenUntil("2027-01-21T12:00:00Z"),
      model: null,
      operation: "personas.startCheck",
      now: NOW,
    }),
  );

  assert.deepEqual(checked, { result: { kind: "Ready", expiresAt: "2027-01-21T12:00:00Z" } });
});
