import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { HostMessage } from "../../control-plane-test/test/channel.ts";
import { env, harness, openTenant, RESULT } from "./hosted-tenant.ts";

after(() => harness.close());

for (const messageType of ["TurnComplete", "SnapshotDone"] as const) {
  for (const when of ["Before", "After"] as const) {
    test(`a turn completes with every line when a release resets the tenant ${when.toLowerCase()} it handles ${messageType}`, async (t) => {
      const id = `ends-${messageType}-${when}`;
      const { tenant, runTurn, connect, turnOf } = await openTenant(id, [id]);
      await runTurn("ending", id, 64);
      const channel = await connect(id, ["ending"]);
      t.after(channel.close);
      const deliver = async (message: HostMessage): Promise<void> => {
        if (message.type === messageType) {
          await tenant().resetOn({ messageType, when });
          await assert.rejects(channel.send(message));
        }
        await channel.send(message);
      };

      await deliver({ type: "TurnLines", turnId: "ending", firstLineSeq: 1, lines: ["{}", RESULT] });
      await deliver({ type: "TurnComplete", turnId: "ending", lastLineSeq: 2, completedAt: new Date().toISOString() });
      const { snapshotId, storageKey } = await channel.next("SnapshotRequest");
      await env.STORE.put(storageKey, "snapshot");
      await deliver({ type: "SnapshotDone", snapshotId, sizeBytes: 8, digest: "0".repeat(64) });

      const { state, lineCount } = await turnOf("ending");
      assert.deepEqual({ state, lineCount }, { state: "Completed", lineCount: 2 });
    });
  }
}
