import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { components } from "@tumpel/openapi/paths";
import { ApiKeyValueSchema, HarnessSchema, SecretVariableValueSchema } from "@tumpel/schemas";
import { z } from "zod";
import { must } from "./client.ts";
import type { Run } from "./run.ts";

type Schemas = components["schemas"];

const ProfileSchema = z.object({
  secretSets: z.record(
    z.string(),
    z.object({
      secrets: z.array(
        z.discriminatedUnion("kind", [
          SecretVariableValueSchema.omit({ value: true }).extend({ valuePrefix: z.string().optional() }),
          ApiKeyValueSchema.omit({ value: true }).extend({ valuePrefix: z.string().optional() }),
        ]),
      ),
    }),
  ),
  personas: z.record(z.string(), z.object({ harness: HarnessSchema, secretSet: z.string() })),
});

export type Profile = z.infer<typeof ProfileSchema>;

export const profile = (name: string): Profile => {
  const file = new URL(`../profiles/${name}.json`, import.meta.url);
  const parsed = ProfileSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
  if (!parsed.success) throw new Error(`profile ${name} is not a seed profile: ${parsed.error.message}`);
  return parsed.data;
};

export const generator = (seed: string): (() => string) => {
  let drawn = 0;
  return () => {
    drawn += 1;
    return createHash("sha256").update(`${seed}:${drawn}`).digest("hex").slice(0, 32);
  };
};

export type Seeded = {
  secretSets: Record<string, Schemas["SecretSet"]>;
  personas: Record<string, Pick<Schemas["Persona"], "personaId" | "name">>;
};

export const seed = async (run: Run, wanted: Profile): Promise<Seeded> => {
  const draw = generator(run.prefix);
  const secretSets: Seeded["secretSets"] = {};
  for (const [key, set] of Object.entries(wanted.secretSets)) {
    const created = must(
      await run.api.POST("/v1/secret-sets", {
        body: {
          name: `${run.prefix}${key}`,
          secrets: set.secrets.map(({ valuePrefix = "", ...secret }) => ({
            ...secret,
            value: `${valuePrefix}${draw()}`,
          })),
        },
      }),
      "POST /v1/secret-sets",
    );
    run.ledger.record("SecretSet", created.secretSetId);
    secretSets[key] = created;
  }
  const personas: Seeded["personas"] = {};
  for (const [key, persona] of Object.entries(wanted.personas)) {
    const secretSet = secretSets[persona.secretSet];
    if (secretSet === undefined)
      throw new Error(`persona ${key} names secret set ${persona.secretSet}, which the profile lacks`);
    const created = must(
      await run.api.POST("/v1/personas", {
        body: {
          name: `${run.prefix}${key}`,
          harness: persona.harness,
          secretSetId: secretSet.secretSetId,
          connectorIds: [],
        },
      }),
      "POST /v1/personas",
    );
    run.ledger.record("Persona", created.personaId);
    personas[key] = { personaId: created.personaId, name: created.name };
  }
  return { secretSets, personas };
};
