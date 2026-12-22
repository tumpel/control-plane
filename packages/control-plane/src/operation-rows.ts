import { AsyncLocalStorage } from "node:async_hooks";
import { type MetricSinkEnv, operationalIndex, writeOperationalMetric } from "./metrics-sink.ts";
import type { Rows } from "./usage-meter.ts";

const operationCursors = new AsyncLocalStorage<Rows[]>();

export const countCursor = (cursor: Rows): void => {
  operationCursors.getStore()?.push(cursor);
};

export const reportingRows = async <Result>(
  env: MetricSinkEnv,
  tenantId: string,
  dimensions: Record<string, string>,
  operation: () => Promise<Result>,
): Promise<Result> => {
  const cursors: Rows[] = [];
  try {
    return await operationCursors.run(cursors, operation);
  } finally {
    const point = { index: operationalIndex(tenantId), at: Date.now(), dimensions };
    const rowsRead = cursors.reduce((sum, cursor) => sum + cursor.rowsRead, 0);
    const rowsWritten = cursors.reduce((sum, cursor) => sum + cursor.rowsWritten, 0);
    writeOperationalMetric(env, { ...point, metric: "controlplane.operation.rowsRead", value: rowsRead });
    writeOperationalMetric(env, { ...point, metric: "controlplane.operation.rowsWritten", value: rowsWritten });
  }
};
