import {
  InlinePersonaFileReadSchema,
  type PersonaCreateSchema,
  PersonaFileLimit,
  type PersonaFilePatchSchema,
  type PersonaFileSchema,
  PersonaSchema,
} from "@tumpel/schemas";
import type { z } from "zod";
import { decodeBase64, encodeBase64 } from "./channel/protocol.ts";
import type { HarnessCatalogEntry } from "./harness-catalog.ts";
import type { Problem } from "./http.ts";
import { type SignerEnv, signerOf } from "./presign.ts";

export type PersonaFileWrite = NonNullable<z.infer<typeof PersonaCreateSchema>["files"]>[number];

export interface StoredFile {
  path: string;
  mediaType: string;
  digest: string;
  sizeBytes: number;
}

export interface CheckedFile extends StoredFile {
  bytes: Uint8Array<ArrayBuffer> | null;
}

export interface BlobStore {
  put(key: string, bytes: Uint8Array<ArrayBuffer>): Promise<unknown>;
  get(key: string): Promise<{ size: number; arrayBuffer(): Promise<ArrayBuffer> } | null>;
}

const StoredPersonaFileRowSchema = InlinePersonaFileReadSchema.omit({ source: true, content: true });
type StoredPersonaFileRow = z.infer<typeof StoredPersonaFileRowSchema>;
export const StoredPersonaSchema = PersonaSchema.extend({ files: StoredPersonaFileRowSchema.array() });
export type StoredPersona = z.infer<typeof StoredPersonaSchema>;
export type Persona = z.infer<typeof PersonaSchema>;
type PersonaFile = z.infer<typeof PersonaFileSchema>;

export interface PersonaReadEnv extends SignerEnv {
  STORE: BlobStore;
  R2_BUCKET_NAME: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
}

export type Checked = { ok: true; files: CheckedFile[] } | { ok: false; problem: Problem };

export const UPLOAD_TTL_SECONDS = 900;
export const DOWNLOAD_TTL_SECONDS = 900;

export const UPLOAD_FIX = `Upload a file larger than ${PersonaFileLimit.InlineFileBytes} bytes first, then name it as a Stored file by digest`;

export const personaFileKey = (tenantId: string, digest: string): string => `${tenantId}/persona-files/${digest}`;

export const sha256Hex = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

const UTF8_APPLICATION_TYPES: ReadonlySet<string> = new Set([
  "application/javascript",
  "application/ecmascript",
  "application/yaml",
  "application/toml",
  "application/csv",
  "application/x-www-form-urlencoded",
]);

export const selectsUtf8 = (mediaType: string): boolean => {
  const essence = (mediaType.split(";")[0] ?? "").trim().toLowerCase();
  const slash = essence.indexOf("/");
  if (slash < 0) return false;
  const type = essence.slice(0, slash);
  const subtype = essence.slice(slash + 1);
  return (
    type === "text" ||
    subtype === "json" ||
    subtype === "xml" ||
    subtype.endsWith("+json") ||
    subtype.endsWith("+xml") ||
    UTF8_APPLICATION_TYPES.has(essence)
  );
};

export const inlineEncoding = (mediaType: string): string => (selectsUtf8(mediaType) ? "plain UTF-8 text" : "base64");

export const decodeInline = (mediaType: string, content: string): Uint8Array<ArrayBuffer> | null => {
  if (!selectsUtf8(mediaType)) return decodeBase64(content);
  return content.isWellFormed() ? new Uint8Array(new TextEncoder().encode(content)) : null;
};

export const encodeInline = (mediaType: string, bytes: Uint8Array<ArrayBuffer>): string =>
  selectsUtf8(mediaType)
    ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
    : encodeBase64(bytes);

export const inlineSent = async (
  mediaType: string,
  content: string,
): Promise<{ mediaType: string; digest: string; sizeBytes: number; content: string } | null> => {
  const bytes = decodeInline(mediaType, content);
  if (bytes === null) return null;
  return { mediaType, digest: await sha256Hex(bytes), sizeBytes: bytes.byteLength, content };
};

const refused = (title: string, detail: string, fix: string): Checked => ({
  ok: false,
  problem: { code: "InvalidRequest", title, detail, fix },
});

const decoded = async (write: PersonaFileWrite): Promise<CheckedFile | null> => {
  if (write.source === "Stored") {
    const { path, mediaType, digest, sizeBytes } = write;
    return { path, mediaType, digest, sizeBytes, bytes: null };
  }
  const bytes = decodeInline(write.mediaType, write.content);
  if (bytes === null) return null;
  return {
    path: write.path,
    mediaType: write.mediaType,
    digest: await sha256Hex(bytes),
    sizeBytes: bytes.byteLength,
    bytes,
  };
};

export const checkFiles = async (
  entry: HarnessCatalogEntry,
  writes: readonly PersonaFileWrite[],
  operation: string,
): Promise<Checked> => {
  const seen = new Set<string>();
  const accepted = entry.personaFilePaths;
  for (const write of writes) {
    if (seen.has(write.path)) {
      return refused(
        "Repeated persona file",
        `${operation} lists the path ${write.path} more than once`,
        "List each path of a persona once",
      );
    }
    seen.add(write.path);
    if (!accepted.includes(write.path)) {
      return refused(
        "Path not read by the harness",
        accepted.length === 0
          ? `${operation} gives ${entry.harness} a file at ${write.path}, and ${entry.harness} ${entry.harnessVersion} reads no persona files`
          : `${operation} gives ${entry.harness} a file at ${write.path}, which ${entry.harness} ${entry.harnessVersion} does not read; it accepts ${accepted.join(", ")}`,
        "Put the file at one of the accepted paths, relative to the harness home, or leave it out",
      );
    }
  }
  const files: CheckedFile[] = [];
  for (const write of writes) {
    const file = await decoded(write);
    if (file === null) {
      return refused(
        "Persona file content does not match its media type",
        `${operation} sends ${write.path} as ${write.mediaType}, whose content must be ${inlineEncoding(write.mediaType)}, and it is not`,
        `Send a ${write.mediaType} file as ${inlineEncoding(write.mediaType)} in content`,
      );
    }
    if (file.bytes !== null && file.sizeBytes > PersonaFileLimit.InlineFileBytes) {
      return refused(
        "Persona file too large to send inline",
        `${operation} sends ${file.path} inline with ${file.sizeBytes} bytes, over the ${PersonaFileLimit.InlineFileBytes}-byte inline cap`,
        UPLOAD_FIX,
      );
    }
    files.push(file);
  }
  const total = files.reduce((sum, file) => sum + file.sizeBytes, 0);
  if (total > PersonaFileLimit.PersonaBytes) {
    return refused(
      "Persona files too large",
      `${operation} gives the persona ${total} bytes of files, over the ${PersonaFileLimit.PersonaBytes}-byte cap on a persona`,
      "Trim the files or split them across personas",
    );
  }
  return { ok: true, files };
};

export const storeFiles = async (
  store: BlobStore,
  tenantId: string,
  files: readonly CheckedFile[],
  operation: string,
): Promise<{ ok: true; files: StoredFile[] } | { ok: false; problem: Problem }> => {
  for (const file of files) {
    const key = personaFileKey(tenantId, file.digest);
    if (file.bytes !== null) {
      await store.put(key, file.bytes);
      continue;
    }
    const held = await store.get(key);
    if (held === null) {
      return {
        ok: false,
        problem: {
          code: "NotFound",
          title: "Persona file not uploaded",
          detail: `${operation} names ${file.path} by digest ${file.digest}, which the store does not hold`,
          fix: UPLOAD_FIX,
        },
      };
    }
    if (held.size !== file.sizeBytes) {
      return {
        ok: false,
        problem: {
          code: "InvalidRequest",
          title: "Persona file size differs",
          detail: `${operation} names ${file.path} with ${file.sizeBytes} bytes, and the store holds ${held.size} bytes under digest ${file.digest}`,
          fix: "Upload the file again to a fresh presigned URL and name it with its own digest and size",
        },
      };
    }
    const digest = await sha256Hex(new Uint8Array(await held.arrayBuffer()));
    if (digest !== file.digest) {
      return {
        ok: false,
        problem: {
          code: "InvalidRequest",
          title: "Persona file digest differs",
          detail: `${operation} names ${file.path} by digest ${file.digest}, and the bytes the store holds under it hash to ${digest}`,
          fix: "Upload the file's own bytes again to a fresh presigned URL for its digest, then repeat the write",
        },
      };
    }
  }
  return {
    ok: true,
    files: files.map(({ path, mediaType, digest, sizeBytes }) => ({ path, mediaType, digest, sizeBytes })),
  };
};

export type PersonaFilePatch = z.infer<typeof PersonaFilePatchSchema>;

export type Patched = { ok: true; files: PersonaFileWrite[] } | { ok: false; status: 404 | 422; problem: Problem };

const editedBytes = async (
  store: BlobStore,
  tenantId: string,
  file: StoredFile,
  oldText: string,
  newText: string,
  operation: string,
): Promise<{ ok: true; bytes: Uint8Array<ArrayBuffer> } | { ok: false; problem: Problem }> => {
  const held = await store.get(personaFileKey(tenantId, file.digest));
  if (held === null) throw new Error(`the store holds no bytes for ${file.path} under digest ${file.digest}`);
  const bytes = new Uint8Array(await held.arrayBuffer());
  const text = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(bytes);
  if (encodeBase64(new TextEncoder().encode(text)) !== encodeBase64(bytes)) {
    return {
      ok: false,
      problem: {
        code: "InvalidRequest",
        title: "Persona file is not text",
        detail: `${operation} edits ${file.path}, whose bytes are not UTF-8 text`,
        fix: "Replace the whole file with a Put patch instead",
      },
    };
  }
  const occurrences = text.split(oldText).length - 1;
  if (occurrences !== 1) {
    return {
      ok: false,
      problem: {
        code: "InvalidRequest",
        title: "Edit text not unique",
        detail: `${operation} replaces oldText in ${file.path}, where it occurs ${occurrences} times instead of once`,
        fix: "Read the persona and pass an oldText that occurs exactly once in the file, with enough surrounding text to make it unique",
      },
    };
  }
  return { ok: true, bytes: new Uint8Array(new TextEncoder().encode(text.replace(oldText, () => newText))) };
};

export const patchFiles = async (
  store: BlobStore,
  tenantId: string,
  files: readonly StoredFile[],
  patch: PersonaFilePatch,
  operation: string,
): Promise<Patched> => {
  const kept = files.map(
    ({ path, mediaType, digest, sizeBytes }): PersonaFileWrite => ({
      source: "Stored",
      path,
      mediaType,
      digest,
      sizeBytes,
    }),
  );
  if (patch.kind === "Put") {
    const { file: put } = patch;
    const replaces = kept.some((file) => file.path === put.path);
    return { ok: true, files: replaces ? kept.map((file) => (file.path === put.path ? put : file)) : [...kept, put] };
  }
  const current = files.find((file) => file.path === patch.path);
  if (current === undefined) {
    return {
      ok: false,
      status: 404,
      problem: {
        code: "NotFound",
        title: "No such persona file",
        detail: `${operation} names ${patch.path}, which is no file of the persona`,
        fix: "Read the persona and name one of its file paths, or add the file with a Put patch",
      },
    };
  }
  if (patch.kind === "Remove") return { ok: true, files: kept.filter((file) => file.path !== patch.path) };
  const edited = await editedBytes(store, tenantId, current, patch.oldText, patch.newText, operation);
  if (!edited.ok) return { ok: false, status: 422, problem: edited.problem };
  const digest = await sha256Hex(edited.bytes);
  await store.put(personaFileKey(tenantId, digest), edited.bytes);
  const write: PersonaFileWrite = {
    source: "Stored",
    path: patch.path,
    mediaType: current.mediaType,
    digest,
    sizeBytes: edited.bytes.byteLength,
  };
  return { ok: true, files: kept.map((file) => (file.path === patch.path ? write : file)) };
};

const fileRead = async (
  env: PersonaReadEnv,
  tenantId: string,
  file: StoredPersonaFileRow,
  now: number,
): Promise<PersonaFile> => {
  const key = personaFileKey(tenantId, file.digest);
  if (file.sizeBytes > PersonaFileLimit.InlineFileBytes) {
    const signer = signerOf(env, env.R2_BUCKET_NAME, env.R2_ACCESS_KEY_ID, env.R2_SECRET_ACCESS_KEY);
    return {
      ...file,
      source: "Stored",
      downloadUrl: await signer.presign("GET", key, DOWNLOAD_TTL_SECONDS, new Date(now)),
      downloadExpiresAt: new Date(now + DOWNLOAD_TTL_SECONDS * 1000).toISOString(),
    };
  }
  const held = await env.STORE.get(key);
  if (held === null) throw new Error(`the store holds no bytes for ${file.path} under digest ${file.digest}`);
  return { ...file, source: "Inline", content: encodeInline(file.mediaType, new Uint8Array(await held.arrayBuffer())) };
};

export const readPersona = async (env: PersonaReadEnv, persona: StoredPersona, now: number): Promise<Persona> =>
  PersonaSchema.parse({
    ...persona,
    files: await Promise.all(persona.files.map((file) => fileRead(env, persona.tenantId, file, now))),
  });
