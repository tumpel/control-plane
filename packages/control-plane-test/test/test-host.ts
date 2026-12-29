import { generateKeyPairSync } from "node:crypto";
import { must } from "@tumpel/control-plane-seed/client";
import type { Run } from "@tumpel/control-plane-seed/run";
import type { paths } from "@tumpel/supervisor-api/paths";
import createClient from "openapi-fetch";
import { type Channel, type Dialled, type HostLine, newLine } from "./channel.ts";
import { dialSigned } from "./signed-host.ts";

export type TestHost = {
  hostId: string;
  origin: string;
  installCommand: string;
  line: HostLine;
  dial(over?: Partial<Dialled>): Channel;
};

export const enrolTestHost = async (run: Run, placement: "Open" | "Paused", name = "host"): Promise<TestHost> => {
  const keys = generateKeyPairSync("ed25519");
  const publicKey = Buffer.from(keys.publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("base64");
  const { token, installCommand } = must(
    await run.api.POST("/v1/enrolment-tokens", { body: { expiresInSeconds: 600 } }),
    "POST /v1/enrolment-tokens",
  );
  const origin = / --endpoint (\S+) /.exec(installCommand)?.[1];
  if (origin === undefined) throw new Error(`the install command names no address: ${installCommand}`);
  const { hostId } = must(
    await createClient<paths>({ baseUrl: origin }).POST("/v1/hosts/enrol", {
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
    origin,
    installCommand,
    line,
    dial: (over) => dialSigned({ origin, hostId, key: keys.privateKey, line, ...over }),
  };
};
