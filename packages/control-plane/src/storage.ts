export class StorageFailed extends Error {}

const retryableR2Codes = new Set([10001, 10043, 10058]);

export const storageFailed = (error: unknown): error is Error => {
  if (error instanceof StorageFailed) return true;
  if (!(error instanceof Error)) return false;
  const code = /^\w+: .* \((\d+)\)$/s.exec(error.message)?.[1];
  return code !== undefined && retryableR2Codes.has(Number(code));
};
