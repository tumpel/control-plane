import { hkdfSync } from "node:crypto";
import { PushNotificationSchema } from "@tumpel/schemas";

export const decryptPush = async (body: Buffer, { privateKey, publicKey }: CryptoKeyPair, auth: string) => {
  const salt = body.subarray(0, 16);
  const serverPublicBytes = body.subarray(21, 86);
  const serverPublic = await crypto.subtle.importKey(
    "raw",
    Uint8Array.from(serverPublicBytes),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: serverPublic }, privateKey, 256);
  const clientPublic = Buffer.from(await crypto.subtle.exportKey("raw", publicKey));
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), clientPublic, serverPublicBytes]);
  const ikm = hkdfSync("sha256", Buffer.from(shared), Buffer.from(auth, "base64url"), keyInfo, 32);
  const cek = hkdfSync("sha256", Buffer.from(ikm), salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdfSync("sha256", Buffer.from(ikm), salt, Buffer.from("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["decrypt"]);
  const encrypted = Uint8Array.from(body.subarray(86));
  const padded = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, encrypted));
  const delimiter = padded.indexOf(2);
  if (delimiter === -1) throw new Error("the decrypted push payload has no final-record delimiter");
  return PushNotificationSchema.parse(JSON.parse(new TextDecoder().decode(padded.subarray(0, delimiter))));
};
