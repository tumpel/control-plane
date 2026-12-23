import type { DeviceClientSchema, SessionClientSchema, SignInClientSchema, SoftLimitPassSchema } from "@tumpel/schemas";
import type { z } from "zod";
import { windowEnd, windowStart } from "./limits.ts";

export type SignedInClient =
  | z.infer<typeof SessionClientSchema>
  | z.infer<typeof DeviceClientSchema>
  | z.infer<typeof SignInClientSchema>;
export type ClientCall = { client: SignedInClient; call: string };
type SoftLimitPass = z.infer<typeof SoftLimitPassSchema>;
type ClientUse = { client: SignedInClient; used: number; calls: Map<string, number> };

const LISTED_CALLS = 10;

export const idOf = (client: SignedInClient): string => {
  if (client.kind === "Session") return client.sessionId;
  return client.kind === "Device" ? client.deviceId : client.grantId;
};

export class WriteCount {
  private start = 0;
  private used = 0;
  private clients = new Map<string, ClientUse>();
  private lastOver = 0;

  add(writes: number, by: ClientCall | null, now: number): void {
    const start = windowStart("Minute", now);
    if (start !== this.start) {
      this.start = start;
      this.used = 0;
      this.clients = new Map();
    }
    this.used += writes;
    if (by === null || writes === 0) return;
    const { client, call } = by;
    const key = `${client.kind} ${idOf(client)}`;
    const { used, calls } = this.clients.get(key) ?? { used: 0, calls: new Map<string, number>() };
    calls.set(call, (calls.get(call) ?? 0) + writes);
    this.clients.set(key, { client, used: used + writes, calls });
  }

  passed(softPerMinute: number): SoftLimitPass | null {
    if (this.used <= softPerMinute || this.lastOver === this.start) return null;
    if (windowEnd("Minute", this.lastOver) === this.start) {
      this.signalled();
      return null;
    }
    const [most] = [...this.clients.values()].sort((a, b) => b.used - a.used);
    return {
      limit: "Writes",
      scope: "Tenant",
      softPerMinute,
      used: this.used,
      since: this.start,
      ...(most === undefined
        ? {}
        : {
            most: {
              client: most.client,
              used: most.used,
              calls: [...most.calls]
                .map(([call, used]) => ({ call, used }))
                .sort((a, b) => b.used - a.used)
                .slice(0, LISTED_CALLS),
            },
          }),
    };
  }

  signalled(): void {
    this.lastOver = this.start;
  }
}
