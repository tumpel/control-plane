import { AsyncLocalStorage } from "node:async_hooks";
import type { Rows } from "./usage-meter.ts";

const operationCursors = new AsyncLocalStorage<Rows[]>();

export const countCursor = (cursor: Rows): void => {
  operationCursors.getStore()?.push(cursor);
};

export const countingRows = async <Result>(
  operation: () => Promise<Result>,
  report: (rows: Rows) => void,
): Promise<Result> => {
  const cursors: Rows[] = [];
  try {
    return await operationCursors.run(cursors, operation);
  } finally {
    report({
      rowsRead: cursors.reduce((sum, cursor) => sum + cursor.rowsRead, 0),
      rowsWritten: cursors.reduce((sum, cursor) => sum + cursor.rowsWritten, 0),
    });
  }
};
