import {
  type DispatchFile,
  type DispatchVariable,
  modelProvider,
  type SecretKey,
  type SecretMember,
} from "@tumpel/api/credentials";
import type { ExpiredCredentialRefusalSchema } from "@tumpel/schemas";
import type { z } from "zod";
import type { HarnessCatalogEntry } from "./harness-catalog.ts";

type Catalog = Pick<HarnessCatalogEntry, "credentialChoice" | "credentials">;
type Member = SecretKey | SecretMember;
export type CredentialRefusal = z.infer<typeof ExpiredCredentialRefusalSchema>;

export const harnessCredentialOf = <T extends Member>(
  entry: Catalog,
  members: readonly T[],
  model: string,
  now: number,
): { kind: "Matched"; credential: Catalog["credentials"][number]; member: T } | CredentialRefusal | undefined => {
  const provider = entry.credentialChoice === "ModelProvider" ? modelProvider(model) : null;
  for (const credential of entry.credentials) {
    if (provider !== null && credential.provider !== provider) continue;
    const named = members.find(
      ({ name, kind }) =>
        name === credential.variable &&
        (credential.kind === "CredentialFile" ? kind === "CredentialFile" : kind !== "CredentialFile"),
    );
    const member =
      credential.kind === "CredentialFile"
        ? named
        : (named ??
          members.find(
            (member) =>
              member.kind === credential.kind && "provider" in member && member.provider === credential.provider,
          ));
    if (member === undefined) continue;
    if (member.kind === "SubscriptionToken" && Date.parse(member.expiresAt) <= now) {
      return { kind: "Expired", name: member.name, expiresAt: member.expiresAt };
    }
    return { kind: "Matched", credential, member };
  }
  return undefined;
};

export const dispatchVariables = (
  entry: Catalog,
  members: readonly SecretMember[],
  model: string,
  now: number,
):
  | {
      kind: "Ready";
      variables: DispatchVariable[];
      arguments: string[];
      memberName?: string;
      credentialFile?: DispatchFile;
    }
  | CredentialRefusal => {
  const environment = members.filter(({ kind }) => kind !== "CredentialFile");
  const match = harnessCredentialOf(entry, members, model, now);
  if (match === undefined) {
    return { kind: "Ready", variables: environment.map(({ name, value }) => ({ name, value })), arguments: [] };
  }
  if (match.kind === "Expired") return match;
  const { credential, member } = match;
  const taken = new Set(
    entry.credentials.flatMap(({ variable, fixed }) => [variable, ...fixed.map(({ name }) => name)]),
  );
  const others = environment
    .filter((each) => each !== member && !taken.has(each.name))
    .map(({ name, value }) => ({ name, value }));
  const variables = [...credential.fixed, ...others];
  if (credential.kind === "CredentialFile") {
    if (credential.path === undefined)
      throw new Error(`the catalog maps the CredentialFile ${credential.variable} to no path`);
    return {
      kind: "Ready",
      memberName: member.name,
      variables,
      arguments: credential.arguments,
      credentialFile: { path: credential.path, value: member.value },
    };
  }
  return {
    kind: "Ready",
    memberName: member.name,
    variables: [{ name: credential.variable, value: member.value }, ...variables],
    arguments: credential.arguments,
  };
};
