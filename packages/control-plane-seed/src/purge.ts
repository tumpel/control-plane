import { parseArgs } from "node:util";
import { type Api, must, signIn } from "./client.ts";
import { type Kind, RUN_PREFIX, remove } from "./run.ts";

type Page<T> = { items: T[]; nextCursor?: string | null };

const everyPage = async <T>(list: (after: string | undefined) => Promise<Page<T>>): Promise<T[]> => {
  const items: T[] = [];
  for (let after: string | undefined; ; ) {
    const page = await list(after);
    items.push(...page.items);
    if (!page.nextCursor) return items;
    after = page.nextCursor;
  }
};

const { values } = parseArgs({ options: { prefix: { type: "string" } } });
const prefix = values.prefix ?? "";
if (!prefix.startsWith(RUN_PREFIX)) {
  throw new Error(`--prefix ${prefix} must start with ${RUN_PREFIX}, the prefix every contract test name carries`);
}

const ownName = `${prefix}purge`;
const api: Api = await signIn(ownName);
const search = { search: prefix };

const doomed: { kind: Kind; id: string; name: string }[] = [
  ...(
    await everyPage(async (after) =>
      must(await api.GET("/v1/personas", { params: { query: { ...search, after } } }), "GET /v1/personas"),
    )
  ).map(({ personaId, name }) => ({ kind: "Persona" as const, id: personaId, name })),
  ...(
    await everyPage(async (after) =>
      must(await api.GET("/v1/hosts", { params: { query: { ...search, after } } }), "GET /v1/hosts"),
    )
  ).map(({ hostId, name }) => ({ kind: "Host" as const, id: hostId, name })),
  ...(
    await everyPage(async (after) =>
      must(await api.GET("/v1/secret-sets", { params: { query: { ...search, after } } }), "GET /v1/secret-sets"),
    )
  ).map(({ secretSetId, name }) => ({ kind: "SecretSet" as const, id: secretSetId, name })),
  ...(
    await everyPage(async (after) =>
      must(await api.GET("/v1/devices", { params: { query: { ...search, after } } }), "GET /v1/devices"),
    )
  )
    .map(({ deviceId, name }) => ({ kind: "Device" as const, id: deviceId, name }))
    .toSorted((one, other) => Number(one.name === ownName) - Number(other.name === ownName)),
];

for (const { kind, id, name } of doomed.filter(({ name }) => name.startsWith(prefix))) {
  await remove(api, kind, id);
  console.log(`purged ${kind} ${name} (${id})`);
}
