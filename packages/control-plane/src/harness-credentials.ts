import {
  type CredentialRefusal,
  type DispatchFile,
  type DispatchVariable,
  modelProvider,
  type SecretKey,
  type SecretMember,
} from "@tumpel/api/credentials";
import type { HarnessCatalogEntry } from "./harness-catalog.ts";

type Catalog = Pick<HarnessCatalogEntry, "credentialChoice" | "credentials">;
type Member = SecretKey | SecretMember;

export const harnessCredentialOf = <T extends Member>(
  entry: Catalog,
  members: readonly T[],
  model: string,
): { credential: Catalog["credentials"][number]; member: T } | undefined => {
  const provider = entry.credentialChoice === "ModelProvider" ? modelProvider(model) : null;
  for (const credential of entry.credentials) {
    if (provider !== null && credential.provider !== provider) continue;
    const member =
      members.find(({ name }) => name === credential.variable) ??
      members.find(
        (member) => member.kind === credential.kind && "provider" in member && member.provider === credential.provider,
      );
    if (member !== undefined) return { credential, member };
  }
  if (provider === null) return undefined;
  for (const credential of entry.credentials) {
    const member = members.find(({ name }) => name === credential.variable);
    if (member !== undefined) return { credential, member };
  }
  return undefined;
};

export const expiredCredential = (
  member: Member | undefined,
  now: number,
): Extract<CredentialRefusal, { kind: "Expired" }> | undefined =>
  member?.kind === "SubscriptionToken" && Date.parse(member.expiresAt) <= now
    ? { kind: "Expired", name: member.name, expiresAt: member.expiresAt }
    : undefined;

export const dispatchVariables = (
  entry: Catalog,
  members: readonly SecretMember[],
  match: ReturnType<typeof harnessCredentialOf<SecretMember>>,
): {
  variables: DispatchVariable[];
  arguments: string[];
  credentialFile?: DispatchFile;
} => {
  if (match === undefined) {
    return { variables: members.map(({ name, value }) => ({ name, value })), arguments: [] };
  }
  const { credential, member } = match;
  const taken = new Set(
    entry.credentials.flatMap(({ variable, fixed }) => [variable, ...fixed.map(({ name }) => name)]),
  );
  const others = members
    .filter((each) => each !== member && !taken.has(each.name))
    .map(({ name, value }) => ({ name, value }));
  const variables = [...credential.fixed, ...others];
  if (credential.kind === "CredentialFile") {
    if (credential.path === undefined)
      throw new Error(`the catalog maps the CredentialFile ${credential.variable} to no path`);
    return {
      variables,
      arguments: credential.arguments,
      credentialFile: { path: credential.path, value: member.value },
    };
  }
  return {
    variables: [{ name: credential.variable, value: member.value }, ...variables],
    arguments: credential.arguments,
  };
};
