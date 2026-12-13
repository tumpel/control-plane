export type Written<T> = { ok: true; value: T } | { ok: false; constraint: string };

const UNIQUE_FAILED = "UNIQUE constraint failed: ";

export const uniquely = <T>(write: () => T): Written<T> => {
  try {
    return { ok: true, value: write() };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const at = error.message.indexOf(UNIQUE_FAILED);
    if (at === -1) throw error;
    return { ok: false, constraint: error.message.slice(at + UNIQUE_FAILED.length).split(":")[0] ?? "" };
  }
};
