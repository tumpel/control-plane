import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";

const directory = mkdtempSync(join(tmpdir(), "tumpel-receiver-"));
process.on("exit", () => rmSync(directory, { recursive: true }));
const [cert, key] = [join(directory, "cert.pem"), join(directory, "key.pem")];
const OPENSSL = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1"];
const minted = spawnSync(
  "openssl",
  [...OPENSSL, "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert],
  { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" },
);
if (minted.status !== 0) {
  throw new Error(
    `openssl exited with ${minted.status} while it minted the local receiver certificate: ${minted.stderr}`,
  );
}
Object.assign(process.env, {
  TUMPEL_RECEIVER_CERT: cert,
  TUMPEL_RECEIVER_KEY: key,
  NODE_EXTRA_CA_CERTS: cert,
});
setDefaultCACertificates([...getCACertificates("default"), readFileSync(cert, "utf8")]);
