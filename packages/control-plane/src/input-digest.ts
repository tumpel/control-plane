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

export const keyMatcher = (patterns: readonly string[]): ((path: string) => boolean) => {
  const globs = patterns.map((pattern): { removes: boolean; glob: RegExp } => {
    const removes = pattern.startsWith("!");
    return { removes, glob: globPattern(removes ? pattern.slice(1) : pattern) };
  });
  return (path: string): boolean => {
    let matched = false;
    for (const { removes, glob } of globs) {
      if (glob.test(path)) matched = !removes;
    }
    return matched;
  };
};

export const keyFiles = (files: readonly InputFile[], patterns: readonly string[]): InputFile[] => {
  const matches = keyMatcher(patterns);
  return files.filter((file) => matches(file.path)).sort((a, b) => byteOrder(a.path, b.path));
};
