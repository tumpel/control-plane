#!/usr/bin/env node
import { ChannelProtocol, GuestProtocol } from "@tumpel/schemas";
import { releasePins, supervisorRefusal, supervisorRelease } from "./release-download.mjs";

const release = await supervisorRelease(releasePins().supervisor);
const refusal = supervisorRefusal(release, ChannelProtocol, GuestProtocol);
if (refusal) {
  console.error(`pins check failed: ${refusal}`);
  process.exit(1);
}
console.log(`pins: supervisor ${release.supervisorVersion} meets this commit's channel and guest protocols`);
