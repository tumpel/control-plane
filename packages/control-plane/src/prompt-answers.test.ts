import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { PROMPTS_OF } from "./prompt-answers.ts";
import { TENANT_OPERATIONS } from "./tenant-api.ts";

const READ_BY_THEMSELVES = ["steerTurn", "listSteers", "hostMessage"];

test("every operation that answers with a prompt says where its prompts are", () => {
  const answering = Object.entries(TENANT_OPERATIONS).filter(([, { result }]) =>
    JSON.stringify(z.toJSONSchema(result, { unrepresentable: "any" })).includes('"prompt":{'),
  );
  assert.deepEqual(
    answering.map(([operation]) => operation).toSorted(),
    [...Object.keys(PROMPTS_OF), ...READ_BY_THEMSELVES].toSorted(),
  );
});
