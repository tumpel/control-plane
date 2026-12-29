import assert from "node:assert/strict";
import { test } from "node:test";
import { SIGNED_CHANNEL_PROTOCOL } from "../packages/control-plane/src/host-protocol.ts";
import { CHANNEL_WINDOW, checkedPins, supervisorRefusal } from "./release-download.mjs";

const CHANNEL = { Oldest: 18, Version: 19 };
const GUEST = { Oldest: 9, Version: 11 };
const RELEASE = {
  supervisorVersion: "0.1.0",
  channelProtocolOldest: 19,
  channelProtocolVersion: 19,
  guestProtocolOldest: 9,
  guestProtocolVersion: 11,
};

test("a pinned supervisor publishes while its channel and guest windows meet this commit's", () => {
  assert.equal(supervisorRefusal(RELEASE, CHANNEL, GUEST), undefined);
  assert.equal(
    supervisorRefusal({ ...RELEASE, channelProtocolOldest: 19, channelProtocolVersion: 20 }, CHANNEL, GUEST),
    undefined,
  );
  assert.equal(
    supervisorRefusal({ ...RELEASE, channelProtocolOldest: 17, channelProtocolVersion: 18 }, CHANNEL, GUEST),
    undefined,
  );
});

test("a pinned supervisor whose window misses this commit's channel or guest protocol is refused", () => {
  assert.match(
    supervisorRefusal({ ...RELEASE, channelProtocolOldest: 20, channelProtocolVersion: 20 }, CHANNEL, GUEST),
    /supervisor 0\.1\.0 speaks channel protocol 20 to 20, and this commit accepts 18 to 19/,
  );
  assert.match(
    supervisorRefusal({ ...RELEASE, channelProtocolOldest: 16, channelProtocolVersion: 17 }, CHANNEL, GUEST),
    /channel protocol 16 to 17/,
  );
  assert.match(
    supervisorRefusal({ ...RELEASE, guestProtocolOldest: 12, guestProtocolVersion: 12 }, CHANNEL, GUEST),
    /speaks guest protocol 12 to 12, and this commit speaks 9 to 11/,
  );
  assert.match(
    supervisorRefusal({ ...RELEASE, channelProtocolOldest: 19, channelProtocolVersion: 18 }, CHANNEL, GUEST),
    /channel protocol 19 to 18/,
  );
  assert.match(
    supervisorRefusal({ ...RELEASE, guestProtocolOldest: 11, guestProtocolVersion: 9 }, CHANNEL, GUEST),
    /guest protocol 11 to 9/,
  );
});

test("a pinned supervisor that does not speak the signed channel protocol is refused", () => {
  const signed = SIGNED_CHANNEL_PROTOCOL;
  const speaks = (channelProtocolOldest, channelProtocolVersion) =>
    supervisorRefusal({ ...RELEASE, channelProtocolOldest, channelProtocolVersion }, CHANNEL_WINDOW, GUEST);
  assert.equal(speaks(39, signed), undefined);
  assert.match(speaks(39, signed - 1), new RegExp(`speaks channel protocol 39 to ${signed - 1}, and this commit`));
  assert.match(speaks(signed + 1, signed + 1), new RegExp(`speaks channel protocol ${signed + 1} to ${signed + 1}`));
});

test("stage dev runs a supervisor or CLI release candidate, and every stage runs a stable supervisor and CLI", () => {
  assert.deepEqual(checkedPins({ supervisor: "0.1.22-rc.3", cli: "0.4.0-rc.2" }, "dev"), {
    supervisor: "0.1.22-rc.3",
    cli: "0.4.0-rc.2",
  });
  assert.deepEqual(checkedPins({ supervisor: "0.1.22", cli: "0.4.0" }, "prod"), { supervisor: "0.1.22", cli: "0.4.0" });
});

test("a supervisor or CLI release candidate pinned outside stage dev, or any other version, is refused", () => {
  assert.throws(
    () => checkedPins({ supervisor: "0.1.22-rc.3", cli: "0.4.0" }, "prod"),
    /release candidate 0\.1\.22-rc\.3, and only stage dev runs release candidates; pin a stable X\.Y\.Z for prod/,
  );
  assert.throws(
    () => checkedPins({ supervisor: "0.1.22", cli: "0.4.0-rc.2" }, "prod"),
    /cli release candidate 0\.4\.0-rc\.2, and only stage dev runs release candidates; pin a stable X\.Y\.Z for prod/,
  );
  assert.throws(
    () => checkedPins({ supervisor: "0.1.22-main.1", cli: "0.4.0" }, "dev"),
    /not X\.Y\.Z or X\.Y\.Z-rc\.N/,
  );
  assert.throws(
    () => checkedPins({ supervisor: "0.1.22", cli: "0.4.0-main.1" }, "dev"),
    /cli 0\.4\.0-main\.1, not X\.Y\.Z/,
  );
});
