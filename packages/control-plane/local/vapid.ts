import { generateKeyPairSync } from "node:crypto";

const { publicKey, privateKey } = generateKeyPairSync("ec", {
  namedCurve: "P-256",
  publicKeyEncoding: { type: "spki", format: "der" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

export const vapidVars = {
  VAPID_PUBLIC_KEY: publicKey.subarray(-65).toString("base64url"),
  VAPID_SUBJECT: "mailto:push@localhost",
};

export const vapidSecrets = { VAPID_PRIVATE_KEY: privateKey };
