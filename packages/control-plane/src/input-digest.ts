export interface InputFile {
  path: string;
  blobSha: string;
}

const encoder = new TextEncoder();

export const hex = (digest: ArrayBuffer): string =>
  [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

const byteOrder = (a: string, b: string): number => {
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
};

export const inputDigest = async (files: readonly InputFile[]): Promise<string> => {
  const lines = [...files].sort((a, b) => byteOrder(a.path, b.path)).map((file) => `${file.path}\0${file.blobSha}\n`);
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(lines.join(""))));
};

const globPattern = (glob: string): RegExp => {
  let source = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index] ?? "";
    if (glob.startsWith("**/", index)) {
      source += "(?:.*/)?";
      index += 2;
    } else if (glob.startsWith("**", index)) {
      source += ".*";
      index += 1;
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
};

export const keyFiles = (files: readonly InputFile[], patterns: readonly string[]): InputFile[] => {
  const matched = new Set<string>();
  for (const pattern of patterns) {
    const removes = pattern.startsWith("!");
    const glob = globPattern(removes ? pattern.slice(1) : pattern);
    for (const file of files) {
      if (!glob.test(file.path)) continue;
      if (removes) matched.delete(file.path);
      else matched.add(file.path);
    }
  }
  return files.filter((file) => matched.has(file.path)).sort((a, b) => byteOrder(a.path, b.path));
};
