import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { apiUrl, must } from "@tumpel/control-plane-seed/client";
import type { Run } from "@tumpel/control-plane-seed/run";
import { type Channel, dial, type GuestRange, type HostLine, newLine } from "./channel.ts";

export type TestHost = {
  hostId: string;
  installCommand: string;
  line: HostLine;
  dial(key?: KeyObject, guest?: GuestRange, received?: number, origin?: string): Channel;
};

export const enrolTestHost = async (
  run: Run,
  placement: "Open" | "Paused",
  name = "host",
  origin = apiUrl,
): Promise<TestHost> => {
  const keys = generateKeyPairSync("ed25519");
  const publicKey = Buffer.from(keys.publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64");
  const { token, installCommand } = must(
    await run.api.POST("/v1/enrolment-tokens", { body: { expiresInSeconds: 600 } }),
    "POST /v1/enrolment-tokens",
  );
  const { hostId } = must(
    await run.api.POST("/v1/hosts/enrol", {
      baseUrl: origin,
      body: {
        name: `${run.prefix}${name}`,
        architecture: "Amd64",
        cpuCount: 4,
        memoryBytes: 17_179_869_184,
        publicKey,
        supervisorVersion: "ct-test-host",
        enrolmentToken: token,
      },
    }),
    "POST /v1/hosts/enrol",
  );
  run.ledger.record("Host", hostId);
  if (placement === "Paused") {
    must(
      await run.api.PATCH("/v1/hosts/{hostId}", { params: { path: { hostId } }, body: { placement } }),
      "PATCH /v1/hosts/{hostId}",
    );
  }
  const line = newLine();
  return {
    hostId,
    installCommand,
    line,
    dial: (key = keys.privateKey, guestProtocol, received, targetOrigin = origin) =>
      dial({ origin: targetOrigin, hostId, key, guestProtocol, received, line }),
  };
};
