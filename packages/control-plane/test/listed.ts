import { z } from "zod";

export const listItems = <Item extends z.ZodType>(item: Item) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() }).transform((page) => page.items);
