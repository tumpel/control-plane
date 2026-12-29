import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { startRemoteProxySession, unstable_readConfig } from "wrangler";
import { newId } from "../src/id.ts";
import { queryAnalytics } from "../src/metrics-analytics.ts";
import { planCatalog, planSeriesQuery, planTurnQuery, readCatalog, seriesSet, turnPage } from "../src/metrics-query.ts";
import { normaliseDimensions, turnIndex } from "../src/metrics-sink.ts";
import { METRICS_LIMITS } from "../src/metrics-store.ts";

const HOUR = 3_600_000;

const iso = (at) => new Date(at).toISOString();

const value = (outcome) => {
  if (!outcome.ok) throw new Error(`${outcome.problem.title}: ${outcome.problem.detail}`);
  return outcome.value;
};

const main = async () => {
  const missing = ["METRICS_ACCOUNT_ID", "METRICS_READ_TOKEN", "CLOUDFLARE_API_TOKEN"].filter(
    (name) => !process.env[name],
  );
  if (missing.length > 0) throw new Error(`set ${missing.join(", ")} to run the dev validation`);
  const config = unstable_readConfig({
    config: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)),
    env: "dev",
  });
  const session = await startRemoteProxySession(
    { TENANT_METRICS: { type: "durable_object_namespace", class_name: "TenantMetrics" } },
    { workerName: config.name },
  );
  const miniflare = new Miniflare({
    modules: true,
    script: "export default {}",
    durableObjects: {
      TENANT_METRICS: { className: "TenantMetrics", remoteProxyConnectionString: session.remoteProxyConnectionString },
    },
  });
  try {
    const tenantId = `validate-${newId()}`;
    const metrics = (await miniflare.getDurableObjectNamespace("TENANT_METRICS")).getByName(tenantId);
    const instrument = { metric: "turn.tokens", unit: "tok", kind: "Turn", description: "A validation run's tokens" };
    const at = Date.now();
    const base = { harness: "Pi", repository: "https://github.com/acme/app", tokenKind: "Input" };
    const stamped = { ...base, personaId: "persona-1", personaName: "Wise Owl", model: "claude-test" };
    const pointOf = (dimensions, metric = "turn.tokens", turnId = "turn-validate-1") => ({
      metric,
      at: iso(at),
      value: 5,
      dimensions,
      turnId,
      sessionId: "session-validate-1",
    });

    const table = { dataset: "tumpel_metrics_dev", tenantId };
    const now = Date.now();
    const window = { from: iso(now - HOUR), to: iso(now + HOUR) };
    const env = {
      ANALYTICS_API_ORIGIN: config.vars.ANALYTICS_API_ORIGIN,
      METRICS_ACCOUNT_ID: process.env.METRICS_ACCOUNT_ID,
      METRICS_READ_TOKEN: process.env.METRICS_READ_TOKEN,
    };
    const ungrouped = value(planSeriesQuery(table, "turn.tokens", { ...window, bucket: "Hour" }, now, METRICS_LIMITS));
    const groupedQuery = { ...window, bucket: "Hour", groupBy: ["personaId"] };
    const grouped = value(planSeriesQuery(table, "turn.tokens", groupedQuery, now, METRICS_LIMITS));
    const modelQuery = { ...window, bucket: "Hour", groupBy: ["model"] };
    const byModel = value(planSeriesQuery(table, "turn.tokens", modelQuery, now, METRICS_LIMITS));
    const turns = value(planTurnQuery(table, "turn.tokens", window));
    const catalog = value(planCatalog(table, window, METRICS_LIMITS));
    const read = async () => ({
      ungrouped: value(
        seriesSet(
          instrument,
          { ...window, bucket: "Hour" },
          ungrouped,
          value(await queryAnalytics(env, ungrouped.sql)),
          METRICS_LIMITS,
        ),
      ),
      grouped: value(
        seriesSet(instrument, groupedQuery, grouped, value(await queryAnalytics(env, grouped.sql)), METRICS_LIMITS),
      ),
      byModel: value(
        seriesSet(instrument, modelQuery, byModel, value(await queryAnalytics(env, byModel.sql)), METRICS_LIMITS),
      ),
      page: turnPage(value(await queryAnalytics(env, turns.sql)), window, turns),
      catalog: value(readCatalog([instrument], value(await queryAnalytics(env, catalog.sql)), window, METRICS_LIMITS)),
    });
    const countOf = (live) => live.ungrouped.series[0]?.points[0]?.count;
    const canonicalOf = (dimensions) => normaliseDimensions(dimensions, METRICS_LIMITS).canonical;
    const baseBlob = `turn.tokens|${canonicalOf(base)}`;
    const stampedBlob = `turn.tokens|${canonicalOf(stamped)}`;
    const rawSql = `SELECT blob1, blob2 FROM ${table.dataset} WHERE index1 IN ('${tenantId}', '${turnIndex(tenantId)}') GROUP BY blob1, blob2`;
    const rawBlobs = async () =>
      new Set(value(await queryAnalytics(env, rawSql)).map((row) => `${row.blob1}|${row.blob2}`));
    const record = async (batch) => {
      const { refusal } = await metrics.record(batch);
      if (refusal !== undefined) throw new Error(refusal);
    };
    const settle = async (ready) => {
      let live = await read();
      let blobs = await rawBlobs();
      for (let waited = 0; waited < 60_000 && !ready(live, blobs); waited += 3_000) {
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        live = await read();
        blobs = await rawBlobs();
      }
      return { live, blobs };
    };

    await record({ instruments: [instrument], samples: [], turns: [pointOf(base)] });
    let { live, blobs } = await settle((current, seen) => countOf(current) === 1 && seen.has(baseBlob));
    if (countOf(live) !== 1 || !blobs.has(baseBlob)) {
      throw new Error(
        `the original point never became visible on the deployed dev Analytics Engine: ${JSON.stringify({ ungrouped: live.ungrouped, blobs: [...blobs] })}`,
      );
    }

    await record({ instruments: [instrument], samples: [], turns: [pointOf(stamped)] });
    ({ live, blobs } = await settle(
      (current, seen) => countOf(current) === 1 && seen.has(baseBlob) && seen.has(stampedBlob),
    ));
    if (!blobs.has(baseBlob) || !blobs.has(stampedBlob)) {
      throw new Error(
        `both stored points never became visible on a raw Analytics Engine read: ${JSON.stringify([...blobs])}`,
      );
    }
    const [point] = live.ungrouped.series[0]?.points ?? [];
    if (live.ungrouped.series.length !== 1 || point?.count !== 1 || point?.sum !== 5) {
      throw new Error(
        `the ungrouped totals did not read the re-recorded point once: ${JSON.stringify(live.ungrouped)}`,
      );
    }
    const groupedRows = live.grouped.series.map(({ group, points }) => [
      group,
      points.map(({ count, sum }) => [count, sum]),
    ]);
    if (JSON.stringify(groupedRows) !== JSON.stringify([[{ personaId: "persona-1" }, [[1, 5]]]])) {
      throw new Error(`the persona-grouped series did not read the stamped copy once: ${JSON.stringify(live.grouped)}`);
    }
    const modelRows = live.byModel.series.map(({ group, points }) => [
      group,
      points.map(({ count, sum }) => [count, sum]),
    ]);
    if (JSON.stringify(modelRows) !== JSON.stringify([[{ model: "claude-test" }, [[1, 5]]]])) {
      throw new Error(`the model-grouped series did not read the enriched copy once: ${JSON.stringify(live.byModel)}`);
    }
    if (live.page.points.length !== 1 || JSON.stringify(live.page.points[0]?.dimensions) !== JSON.stringify(stamped)) {
      throw new Error(`the turns page did not read the stamped copy once: ${JSON.stringify(live.page)}`);
    }
    const personaFacet = live.catalog.metrics[0]?.facets.find((facet) => facet.dimension === "personaId");
    if (
      personaFacet?.values.length !== 1 ||
      personaFacet.values[0]?.value !== "persona-1" ||
      personaFacet.values[0]?.seriesCount !== 1
    ) {
      throw new Error(`the catalog did not expose the persona-stamped point once: ${JSON.stringify(live.catalog)}`);
    }

    const sampleInstrument = {
      metric: "validation.sample",
      unit: "{x}",
      kind: "Sample",
      description: "A validation run's sample",
    };
    const sampleOf = (model) => ({
      metric: "validation.sample",
      at: iso(at),
      value: 5,
      dimensions: { harness: "Pi", model },
    });
    await record({
      instruments: [sampleInstrument],
      samples: [sampleOf("model-a"), sampleOf("model-b")],
      turns: [],
    });
    const sampleBlobs = ["model-a", "model-b"].map(
      (model) => `validation.sample|${canonicalOf({ harness: "Pi", model })}`,
    );
    ({ blobs } = await settle((_, seen) => sampleBlobs.every((blob) => seen.has(blob))));
    if (!sampleBlobs.every((blob) => blobs.has(blob))) {
      throw new Error(
        `the two model-differing samples never became visible on a raw Analytics Engine read: ${JSON.stringify([...blobs])}`,
      );
    }
    const sampleUngrouped = value(
      planSeriesQuery(table, "validation.sample", { ...window, bucket: "Hour" }, now, METRICS_LIMITS),
    );
    const sampleByModelQuery = { ...window, bucket: "Hour", groupBy: ["model"] };
    const sampleByModel = value(planSeriesQuery(table, "validation.sample", sampleByModelQuery, now, METRICS_LIMITS));
    const sampleTotals = value(
      seriesSet(
        sampleInstrument,
        { ...window, bucket: "Hour" },
        sampleUngrouped,
        value(await queryAnalytics(env, sampleUngrouped.sql)),
        METRICS_LIMITS,
      ),
    );
    const samplePoint = sampleTotals.series[0]?.points[0];
    if (sampleTotals.series.length !== 1 || samplePoint?.count !== 2 || samplePoint?.sum !== 10) {
      throw new Error(
        `the ungrouped totals did not keep the two model-differing samples apart: ${JSON.stringify(sampleTotals)}`,
      );
    }
    const sampleModelRows = value(
      seriesSet(
        sampleInstrument,
        sampleByModelQuery,
        sampleByModel,
        value(await queryAnalytics(env, sampleByModel.sql)),
        METRICS_LIMITS,
      ),
    ).series.map(({ group, points }) => [group, points.map(({ count, sum }) => [count, sum])]);
    if (
      JSON.stringify(sampleModelRows) !==
      JSON.stringify([
        [{ model: "model-a" }, [[1, 5]]],
        [{ model: "model-b" }, [[1, 5]]],
      ])
    ) {
      throw new Error(`the model-grouped series did not keep the samples apart: ${JSON.stringify(sampleModelRows)}`);
    }

    const boundaryInstrument = {
      metric: "turn.cost",
      unit: "uUSD",
      kind: "Turn",
      description: "A validation run's cost",
    };
    const boundary = [
      pointOf({ harness: "Pi", tokenKind: "Input" }, "turn.cost", "turn-boundary"),
      pointOf({ harness: "Pi", tokenKind: "Output" }, "turn.cost", "turn-boundary"),
    ];
    await record({ instruments: [boundaryInstrument], samples: [], turns: boundary });
    const boundaryBlobs = boundary.map((point) => `${point.metric}|${canonicalOf(point.dimensions)}`);
    ({ blobs } = await settle((_, seen) => boundaryBlobs.every((blob) => seen.has(blob))));
    if (!boundaryBlobs.every((blob) => blobs.has(blob))) {
      throw new Error(
        `the equal-value boundary points never became visible on a raw Analytics Engine read: ${JSON.stringify([...blobs])}`,
      );
    }
    let boundaryPlan = value(planTurnQuery(table, "turn.cost", window, 1));
    let boundaryPage = turnPage(value(await queryAnalytics(env, boundaryPlan.sql)), window, boundaryPlan);
    const boundaryPoints = [...boundaryPage.points];
    for (let pages = 0; !boundaryPage.finished && pages < 10; pages += 1) {
      const query = { ...window, cursor: boundaryPage.cursor };
      boundaryPlan = value(planTurnQuery(table, "turn.cost", query, 1));
      boundaryPage = turnPage(value(await queryAnalytics(env, boundaryPlan.sql)), query, boundaryPlan);
      boundaryPoints.push(...boundaryPage.points);
    }
    const boundaryDimensions = boundaryPoints.map((point) => JSON.stringify(point.dimensions)).sort();
    const expectedDimensions = [
      JSON.stringify({ harness: "Pi", tokenKind: "Input" }),
      JSON.stringify({ harness: "Pi", tokenKind: "Output" }),
    ];
    if (
      !boundaryPage.finished ||
      boundaryPoints.length !== 2 ||
      JSON.stringify(boundaryDimensions) !== JSON.stringify(expectedDimensions)
    ) {
      throw new Error(
        `the equal-value page boundary did not page both points through a real read: ${JSON.stringify(boundaryPoints)}`,
      );
    }
    console.log(
      "the deployed dev Analytics Engine reads a re-recorded turn point once, as the enriched copy, in the catalog, the ungrouped totals, the persona-grouped series, the model-grouped series and the turns page, keeps two model-differing samples apart in ungrouped and model-grouped totals, and pages an equal-value boundary through a real cursor read",
    );
  } finally {
    await miniflare.dispose();
    await session.dispose();
  }
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
