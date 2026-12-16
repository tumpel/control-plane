import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { startRemoteProxySession, unstable_readConfig } from "wrangler";
import { newId } from "../src/id.ts";
import { queryAnalytics } from "../src/metrics-analytics.ts";
import { planCatalog, planSeriesQuery, planTurnQuery, readCatalog, seriesSet, turnPage } from "../src/metrics-query.ts";
import { METRICS_LIMITS } from "../src/metrics-store.ts";

const HOUR = 3_600_000;

const iso = (at) => new Date(at).toISOString();

const value = (outcome) => {
  if (!outcome.ok) throw new Error(`${outcome.problem.title}: ${outcome.problem.detail}`);
  return outcome.value;
};

const main = async () => {
  const missing = ["METRICS_ACCOUNT_ID", "METRICS_READ_TOKEN", "CLOUDFLARE_API_TOKEN"].filter((name) => !process.env[name]);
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
    const stamped = { ...base, personaId: "persona-1", personaName: "Wise Owl" };
    const pointOf = (dimensions) => ({
      metric: "turn.tokens",
      at: iso(at),
      value: 5,
      dimensions,
      turnId: "turn-validate-1",
      sessionId: "session-validate-1",
    });

    const table = { dataset: "tumpel_metrics_dev", tenantId };
    const now = Date.now();
    const window = { from: iso(now - HOUR), to: iso(now + HOUR) };
    const env = { METRICS_ACCOUNT_ID: process.env.METRICS_ACCOUNT_ID, METRICS_READ_TOKEN: process.env.METRICS_READ_TOKEN };
    const ungrouped = value(planSeriesQuery(table, "turn.tokens", { ...window, bucket: "Hour" }, now, METRICS_LIMITS));
    const groupedQuery = { ...window, bucket: "Hour", groupBy: ["personaId"] };
    const grouped = value(planSeriesQuery(table, "turn.tokens", groupedQuery, now, METRICS_LIMITS));
    const turns = value(planTurnQuery(table, "turn.tokens", window));
    const catalog = value(planCatalog(table, window, METRICS_LIMITS));
    const read = async () => ({
      ungrouped: value(
        seriesSet(instrument, { ...window, bucket: "Hour" }, ungrouped, await queryAnalytics(env, ungrouped.sql), METRICS_LIMITS),
      ),
      grouped: value(seriesSet(instrument, groupedQuery, grouped, await queryAnalytics(env, grouped.sql), METRICS_LIMITS)),
      page: turnPage(await queryAnalytics(env, turns.sql), window, turns),
      catalog: value(readCatalog([instrument], await queryAnalytics(env, catalog.sql), window, METRICS_LIMITS)),
    });
    const countOf = (live) => live.ungrouped.series[0]?.points[0]?.count;
    const seriesCountOf = (live) =>
      (live.catalog.metrics[0]?.facets ?? []).flatMap((facet) => facet.values).reduce((max, entry) => Math.max(max, entry.seriesCount), 0);
    const settle = async (ready) => {
      let live = await read();
      for (let waited = 0; waited < 60_000 && !ready(live); waited += 3_000) {
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        live = await read();
      }
      return live;
    };

    await metrics.record({ instruments: [instrument], samples: [], turns: [pointOf(base)] });
    let live = await settle((current) => countOf(current) === 1);
    if (countOf(live) !== 1) {
      throw new Error(`the original point never became visible on the deployed dev Analytics Engine: ${JSON.stringify(live.ungrouped)}`);
    }

    await metrics.record({ instruments: [instrument], samples: [], turns: [pointOf(stamped)] });
    live = await settle((current) => countOf(current) === 1 && seriesCountOf(current) === 2);
    if (seriesCountOf(live) !== 2) {
      throw new Error(`both stored points never became visible in the catalog: ${JSON.stringify(live.catalog)}`);
    }
    const [point] = live.ungrouped.series[0]?.points ?? [];
    if (live.ungrouped.series.length !== 1 || point?.count !== 1 || point?.sum !== 5) {
      throw new Error(`the ungrouped totals did not read the re-recorded point once: ${JSON.stringify(live.ungrouped)}`);
    }
    const groupedRows = live.grouped.series.map(({ group, points }) => [group, points.map(({ count, sum }) => [count, sum])]);
    if (JSON.stringify(groupedRows) !== JSON.stringify([[{ personaId: "persona-1" }, [[1, 5]]]])) {
      throw new Error(`the persona-grouped series did not read the stamped copy once: ${JSON.stringify(live.grouped)}`);
    }
    if (live.page.points.length !== 1 || JSON.stringify(live.page.points[0]?.dimensions) !== JSON.stringify(stamped)) {
      throw new Error(`the turns page did not read the stamped copy once: ${JSON.stringify(live.page)}`);
    }
    console.log(
      "the deployed dev Analytics Engine reads a re-recorded turn point once, as the persona-stamped copy, in the ungrouped totals, the persona-grouped series and the turns page",
    );
  } finally {
    await miniflare.dispose();
    await session.dispose();
  }
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
