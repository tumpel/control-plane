import { ListSecretSetsInputSchema, SecretSetListQuerySchema, SecretSetSchema } from "@tumpel/list-schemas";
import type { z } from "zod";

type ListQuery = z.infer<typeof SecretSetListQuerySchema>;
type Order = NonNullable<ListQuery["order"]>;
export const DEFAULT_SECRET_SET_ORDER = "CreatedDescending";

export const secretSetCursor = (after: string, order: Order): { secretSetId: string; key: string | number } | null => {
  const [, cursorOrder, id, sortKey] = /^([^:]+):([^:]+):(.+)$/s.exec(after) ?? [];
  if (cursorOrder !== order || id === undefined || sortKey === undefined) return null;
  const secretSetId = SecretSetSchema.shape.secretSetId.safeParse(id);
  if (!secretSetId.success) return null;
  const key = order.startsWith("Name")
    ? SecretSetSchema.shape.name.safeParse(sortKey)
    : SecretSetSchema.shape.createdAt.safeParse(/^-?\d+$/.test(sortKey) ? Number(sortKey) : sortKey);
  return key.success ? { secretSetId: secretSetId.data, key: key.data } : null;
};

const readableCursor = ({ after, order = DEFAULT_SECRET_SET_ORDER }: ListQuery): boolean =>
  after === undefined || secretSetCursor(after, order) !== null;

const cursorIssue = { path: ["after"], message: "Use the next cursor from a page in the same order" };

export const SecretSetQuery = SecretSetListQuerySchema.strict().refine(readableCursor, cursorIssue);
export const ListSecretSetsInput = ListSecretSetsInputSchema.strict().refine(readableCursor, cursorIssue);
