import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const refs = (value) =>
  [...JSON.stringify(value).matchAll(/"\$ref":"#\/components\/schemas\/([^"]+)"/g)].map(([, name]) => name);

const responseSchemas = (openapi) => {
  const reachable = new Set();
  const pending = Object.values(openapi.paths).flatMap((path) =>
    Object.values(path).flatMap((operation) => refs(operation.responses)),
  );
  while (pending.length > 0) {
    const name = pending.pop();
    if (reachable.has(name)) continue;
    reachable.add(name);
    pending.push(...refs(openapi.components.schemas[name]));
  }
  return [...reachable].sort();
};

export const protocolBreaks = (pinned, served, decode) =>
  responseSchemas(pinned).flatMap((name) => {
    const before = pinned.components.schemas[name];
    const after = served.components.schemas[name];
    if (after === undefined) return [`removed ${name}`];
    const removed = (before.required ?? [])
      .filter((field) => !(after.required ?? []).includes(field))
      .map((field) => `removed required ${name}.${field}`);
    const rejected = Array.isArray(before.enum)
      ? (after.enum ?? [])
          .filter((value) => !before.enum.includes(value))
          .filter((value) => !decode(`${name.split(".").pop()}Schema`, value).success)
          .map((value) => `new ${name}.${value}`)
      : [];
    return [...removed, ...rejected];
  });

const pinnedPackage = async (dashboard, name, dir) => {
  const url = dashboard.devDependencies[name];
  if (url === undefined)
    throw new Error(`The pinned dashboard names no ${name}; pin a dashboard built on a protocol release.`);
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok)
    throw new Error(`${url} answered ${response.status}; check the pinned dashboard's ${name} release.`);
  const target = join(dir, name.replace("@tumpel/", ""));
  mkdirSync(target, { recursive: true });
  execFileSync("tar", ["xz", "--strip-components=1", "-C", target], {
    input: Buffer.from(await response.arrayBuffer()),
  });
  return target;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const dir = join(root, ".tmp", "dashboard-protocol");
  rmSync(dir, { recursive: true, force: true });
  const read = (path) => JSON.parse(readFileSync(path, "utf8"));
  const dashboard = read(join(root, "node_modules/@tumpel/dashboard/package.json"));
  const pinned = await pinnedPackage(dashboard, "@tumpel/openapi", dir);
  const schemas = await pinnedPackage(dashboard, "@tumpel/schemas", dir);
  const served = join(root, "node_modules/@tumpel/openapi");
  const { decode } = await import(pathToFileURL(join(schemas, "schemas.js")).href);
  const [from, to] = [pinned, served].map((path) => read(join(path, "package.json")).version);
  const breaks = protocolBreaks(read(join(pinned, "openapi.json")), read(join(served, "openapi.json")), decode);
  for (const change of breaks)
    console.log(
      `::error::Dashboard ${dashboard.version} reads protocol ${from} and cannot read the served ${to}: ${change}. Ship a dashboard that reads it and pin it first.`,
    );
  if (breaks.length > 0) process.exit(1);
  console.log(`Dashboard ${dashboard.version} reads every response of protocol ${to}.`);
}
