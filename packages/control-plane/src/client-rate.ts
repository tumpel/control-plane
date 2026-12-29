import type { DeviceClientSchema, SessionClientSchema, SignInClientSchema } from "@tumpel/schemas";
import type { z } from "zod";

export type SignedInClient =
  | z.infer<typeof SessionClientSchema>
  | z.infer<typeof DeviceClientSchema>
  | z.infer<typeof SignInClientSchema>;

export const idOf = (client: SignedInClient): string => {
  switch (client.kind) {
    case "Session":
      return client.sessionId;
    case "Device":
      return client.deviceId;
    case "SignIn":
      return client.grantId;
  }
};
