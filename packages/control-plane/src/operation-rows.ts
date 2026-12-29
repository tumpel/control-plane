import { AsyncLocalStorage } from "node:async_hooks";
import { type MetricSinkEnv, operationalIndex, writeOperationalMetric } from "./metrics-sink.ts";

type Rows = { readonly rowsRead: number; readonly rowsWritten: number };
type RowReport = { cursors: Rows[]; dimensions: Record<string, string> };

const rowReports = new AsyncLocalStorage<RowReport>();

export const countCursor = (cursor: Rows): void => {
  rowReports.getStore()?.cursors.push(cursor);
};

export const labelRows = (labels: Record<string, string>): void => {
  const report = rowReports.getStore();
  if (report === undefined) throw new Error("rows are labelled only inside reportingRows");
  Object.assign(report.dimensions, labels);
};

export const reportingRows = async <Result>(
  env: MetricSinkEnv,
  tenantId: string,
  labels: Record<string, string>,
  operation: () => Promise<Result>,
): Promise<Result> => {
  const cursors: Rows[] = [];
  const dimensions = { ...labels };
  try {
    return await rowReports.run({ cursors, dimensions }, operation);
  } finally {
    const point = { index: operationalIndex(tenantId), at: Date.now(), dimensions };
    const rowsRead = cursors.reduce((sum, cursor) => sum + cursor.rowsRead, 0);
    const rowsWritten = cursors.reduce((sum, cursor) => sum + cursor.rowsWritten, 0);
    writeOperationalMetric(env, { ...point, metric: "controlplane.operation.rowsRead", value: rowsRead });
    writeOperationalMetric(env, { ...point, metric: "controlplane.operation.rowsWritten", value: rowsWritten });
  }
};
