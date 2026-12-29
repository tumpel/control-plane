import assert from "node:assert/strict";
import { after, test } from "node:test";
import { claimTurn, finishTurn, type TurnOffer } from "../../control-plane-test/test/turns.ts";
import {
  addConfiguration,
  call,
  configurationOf,
  connect,
  harness,
  host,
  publish,
  SANDBOX,
  store,
  tenant,
} from "./prebuild-host.ts";

after(() => harness.close());

test("a prebuild reads its key when the clock rings, and a rebuild only once the build before it is done", async (t) => {
  await tenant().hostDoor("host", "SupervisorApi");
  host.close();
  const moved = connect("host", host.received());
  t.after(() => moved.close());
  await moved.welcome;
  await publish("0.0.1", "b".repeat(64));

  await addConfiguration(SANDBOX.repository, false);
  const configuration = (await configurationOf(SANDBOX.repository)) as { prebuildConfigurationId: string };
  const ring = () => tenant().ringOf(`key-read/${configuration.prebuildConfigurationId}`);
  const reads = async () => (await store("SELECT due_at FROM prebuild_key_reads")).length;
  assert.equal(await tenant().armedAt(), null);
  assert.equal(await ring(), true);
  const first = await claimTurn(moved);

  await call("setPrebuildConfigurationStatus", { ...configuration, status: "Active", principalId: "principal" });
  assert.equal(await ring(), true);
  assert.deepEqual([await reads(), await ring()], [1, false]);

  const finish = async (offer: TurnOffer): Promise<void> => {
    await finishTurn(offer, moved);
    const { sessionId, boxId } = await moved.next("BoxTeardown");
    await moved.send({ type: "BoxGone", sessionId, boxId });
  };
  await finish(first);
  assert.equal(await ring(), true);
  assert.equal(await reads(), 0);
  await finish(await claimTurn(moved));
  assert.deepEqual(await store("SELECT DISTINCT state FROM prebuild_records"), [{ state: "Done" }]);
});
