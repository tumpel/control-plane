import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REF = "#/components/schemas/";

const resolved = (spec, schema) => {
  let nullable = schema.nullable === true;
  let node = schema;
  while (node.$ref !== undefined || node.allOf !== undefined) {
    node = node.$ref !== undefined ? spec.components.schemas[node.$ref.slice(REF.length)] : node.allOf[0];
    nullable ||= node.nullable === true;
  }
  return { node, nullable };
};

const schemaBreaks = (pinned, served, pinnedSchema, servedSchema, at, seen) => {
  const before = resolved(pinned, pinnedSchema);
  const after = resolved(served, servedSchema);
  const where = at === "" ? "the body" : at;
  if (after.nullable && !before.nullable) return [`${where} may now be null`];
  if (seen.get(before.node)?.has(after.node)) return [];
  seen.set(before.node, (seen.get(before.node) ?? new Set()).add(after.node));
  if (before.node.type !== after.node.type)
    return [`${where} changed type from ${before.node.type} to ${after.node.type}`];
  const field = (name) => (at === "" ? name : `${at}.${name}`);
  const variants = before.node.oneOf ?? before.node.anyOf;
  if (variants !== undefined) {
    const servedVariants = after.node.oneOf ?? after.node.anyOf ?? [];
    const mapping = before.node.discriminator?.mapping;
    const tag = before.node.discriminator?.propertyName;
    if (mapping !== undefined && after.node.discriminator?.propertyName !== tag)
      return [`${where} lost its discriminator ${tag}`];
    if (mapping !== undefined)
      return Object.entries(mapping)
        .filter(([key]) => after.node.discriminator?.mapping?.[key] !== undefined)
        .flatMap(([key, ref]) =>
          schemaBreaks(
            pinned,
            served,
            { $ref: ref },
            { $ref: after.node.discriminator.mapping[key] },
            `${at}(${key})`,
            seen,
          ),
        );
    return servedVariants
      .filter((member) =>
        variants.every((known) => schemaBreaks(pinned, served, known, member, at, new Map()).length > 0),
      )
      .map(() => `${where} has a union member the pinned union lacks`);
  }
  if (before.node.items !== undefined)
    return schemaBreaks(pinned, served, before.node.items, after.node.items, `${at}[]`, seen);
  const required = after.node.required ?? [];
  const properties = after.node.properties ?? {};
  const values = before.node.additionalProperties;
  return [
    ...Object.keys(before.node.properties ?? {})
      .filter((name) => properties[name] === undefined)
      .map((name) => `${field(name)} removed`),
    ...(before.node.required ?? [])
      .filter((name) => properties[name] !== undefined && !required.includes(name))
      .map((name) => `${field(name)} no longer required`),
    ...Object.entries(before.node.properties ?? {})
      .filter(([name]) => properties[name] !== undefined)
      .flatMap(([name, schema]) => schemaBreaks(pinned, served, schema, properties[name], field(name), seen)),
    ...(typeof values === "object"
      ? schemaBreaks(
          pinned,
          served,
          values,
          typeof after.node.additionalProperties === "object" ? after.node.additionalProperties : {},
          field("*"),
          seen,
        )
      : []),
  ];
};

export const protocolBreaks = (pinned, served) =>
  Object.entries(pinned.paths).flatMap(([path, methods]) =>
    Object.entries(methods).flatMap(([method, operation]) => {
      const name = `${method.toUpperCase()} ${path}`;
      const counterpart = served.paths[path]?.[method];
      if (counterpart === undefined) return [`${name}: operation removed`];
      return Object.entries(operation.responses).flatMap(([status, response]) => {
        const answer = counterpart.responses[status];
        const success = status.startsWith("2");
        if (answer === undefined) return success ? [`${name} ${status}: response removed`] : [];
        return Object.entries(response.content ?? {})
          .flatMap(([type, { schema }]) => {
            const body = answer.content?.[type];
            if (body === undefined) return success ? [`${type} body removed`] : [];
            return schemaBreaks(pinned, served, schema, body.schema, "", new Map());
          })
          .map((change) => `${name} ${status}: ${change}`);
      });
    }),
  );

export const aliasMismatch = (dashboard, alias) => {
  const manifest = dashboard.devDependencies["@tumpel/openapi"];
  if (manifest === alias) return undefined;
  return `::error::Dashboard ${dashboard.version} was built on ${manifest}, but packages/dashboard-site pins dashboard-openapi to ${alias}. Set dashboard-openapi to ${manifest} and run npm install.`;
};

const read = (root, path) => JSON.parse(readFileSync(join(root, path), "utf8"));

export const deployedProtocolBreaks = (controlPlaneRoot, dashboardRoot) => {
  const manifest = read(dashboardRoot, "packages/dashboard/package.json");
  const lock = read(dashboardRoot, "package-lock.json");
  const packages = ["@tumpel/openapi", "@tumpel/schemas"].map((name) => {
    const locked = lock.packages?.[`node_modules/${name}`];
    if (
      typeof locked?.resolved !== "string" ||
      typeof locked.version !== "string" ||
      typeof locked.integrity !== "string" ||
      manifest.devDependencies?.[name] !== locked.resolved
    )
      throw new Error(`Dashboard does not lock ${name} consistently; pin the release and run npm install.`);
    const installed = read(dashboardRoot, `node_modules/${name}/package.json`);
    if (installed.version !== locked.version)
      throw new Error(`Dashboard installed ${name} ${installed.version} instead of ${locked.version}; run npm ci.`);
    return { name, version: locked.version };
  });
  if (packages[0].version !== packages[1].version)
    throw new Error(
      `Dashboard uses ${packages[0].name} ${packages[0].version} with ${packages[1].name} ${packages[1].version}; pin both to one protocol release.`,
    );
  const served = read(controlPlaneRoot, "node_modules/@tumpel/openapi/package.json");
  return {
    dashboard: packages[0].version,
    served: served.version,
    breaks: protocolBreaks(
      read(dashboardRoot, "node_modules/@tumpel/openapi/openapi.json"),
      read(controlPlaneRoot, "node_modules/@tumpel/openapi/openapi.json"),
    ),
  };
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const dashboard = read(root, "node_modules/@tumpel/dashboard/package.json");
  const mismatch = aliasMismatch(
    dashboard,
    read(root, "packages/dashboard-site/package.json").devDependencies["dashboard-openapi"],
  );
  if (mismatch !== undefined) {
    console.log(mismatch);
    process.exit(1);
  }
  const pinned = read(root, "node_modules/dashboard-openapi/package.json").version;
  const served = read(root, "node_modules/@tumpel/openapi/package.json").version;
  const breaks = protocolBreaks(
    read(root, "node_modules/dashboard-openapi/openapi.json"),
    read(root, "node_modules/@tumpel/openapi/openapi.json"),
  );
  for (const change of breaks)
    console.log(
      `::error::Dashboard ${dashboard.version} reads protocol ${pinned} and cannot read the served ${served}: ${change}. Ship a dashboard that reads it and pin it first.`,
    );
  if (breaks.length > 0) process.exit(1);
  console.log(`Dashboard ${dashboard.version} reads every response of protocol ${served}.`);
}
