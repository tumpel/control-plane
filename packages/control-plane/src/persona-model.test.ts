import assert from "node:assert/strict";
import { test } from "node:test";
import { MODEL_SETTINGS } from "./harness-catalog.ts";
import { modelIn } from "./persona-model.ts";

const read = (harness: string, text: string): string | null => {
  const settings = MODEL_SETTINGS.get(harness);
  if (settings === undefined) throw new Error(`the catalog lists no settings file for ${harness}`);
  return modelIn(settings, text);
};

test("a settings file names its harness's model in JSON, in TOML, under a nested key and split over two keys", () => {
  assert.deepEqual(
    [
      read("ClaudeCode", '{ "model": "opus", "effortLevel": "high" }'),
      read("Codex", 'model = "gpt-5"\n[features]\nweb = true\n'),
      read("Gemini", '{ "model": { "name": "gemini-pro" } }'),
      read("PiDev", '{ "defaultProvider": "openrouter", "defaultModel": "vendor/model" }'),
    ],
    ["opus", "gpt-5", "gemini-pro", "openrouter/vendor/model"],
  );
});

test("a settings file that does not parse, or lacks a key, names no model", () => {
  assert.deepEqual(
    [
      read("ClaudeCode", "{"),
      read("Codex", "model ="),
      read("Gemini", '{ "model": "gemini-pro" }'),
      read("PiDev", '{ "defaultModel": "vendor/model" }'),
    ],
    [null, null, null, null],
  );
});
