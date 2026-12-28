export const backoff = (base: number, retries: number): number =>
  Math.round(base * 2 ** retries * (0.5 + Math.random() / 2));

export const errorOf = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)));
