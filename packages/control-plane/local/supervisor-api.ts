import { fileURLToPath } from "node:url";
import { unstable_readConfig } from "wrangler";

const config = fileURLToPath(new URL("../../supervisor-api/wrangler.jsonc", import.meta.url));

export const supervisorApiAt = (...hosts: string[]) => ({
  config: { ...unstable_readConfig({ config }), triggers: { crons: [] }, routes: hosts.map((host) => `${host}/*`) },
});
