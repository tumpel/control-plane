const retryableR2Codes = new Set([10001, 10043, 10058]);

export const storageFailed = (error: unknown): error is Error => {
  if (!(error instanceof Error)) return false;
  const code = /^\w+: .* \((\d+)\)$/s.exec(error.message)?.[1];
  return code !== undefined && retryableR2Codes.has(Number(code));
};

export const callDepthReached = (error: unknown): boolean =>
  error instanceof Error && /subrequest depth/i.test(error.message);
