const SUBCOMMANDS = /#\[derive\(Subcommand\)\]\s*(?:#\[[\s\S]*?\]\n\s*)*enum (\w+) \{([\s\S]*?)\n\}/g;
const VARIANTS = /^ {4}([A-Z]\w*)\s*(?:\{([\s\S]*?)^ {4}\}|(?:\([^)]*\))?,)/gm;

export const kebab = (name) => name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();

export const cliCommands = (source, origin) => {
  const enums = new Map(
    [...source.matchAll(SUBCOMMANDS)].map(([, name, body]) => [
      name,
      [...body.matchAll(VARIANTS)].map(([, variant, fields]) => ({
        name: kebab(variant),
        nested: fields?.match(/command: (\w+)/)?.[1],
      })),
    ]),
  );
  const expand = (prefix, enumName) => {
    const variants = enums.get(enumName) ?? [];
    if (variants.length === 0)
      throw new Error(
        `found no command of "${prefix}" in enum ${enumName} of ${origin}; fix the parser in npm-scripts/cli-commands.mjs to read how the CLI declares it`,
      );
    return variants.flatMap(({ name, nested }) =>
      nested ? [`${prefix} ${name}`, ...expand(`${prefix} ${name}`, nested)] : [`${prefix} ${name}`],
    );
  };
  return new Set(expand("tumpel", "Command"));
};
