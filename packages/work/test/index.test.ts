import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_readConfig } from "wrangler";

const config = fileURLToPath(new URL("../wrangler.jsonc", import.meta.url));

for (const env of [undefined, "dev"]) {
  test(`the Worker counts as many tries as its queues give in ${env ?? "prod"}`, () => {
    const { vars, queues } = unstable_readConfig({ config, env });
    assert.deepEqual(
      queues.consumers?.map(({ max_retries }: { max_retries?: number }) => Number(max_retries) + 1),
      [vars.TRIES, vars.TRIES],
    );
  });
}
