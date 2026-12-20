import assert from "node:assert/strict";
import { test } from "node:test";
import { analyticsRefusal } from "./scenarios/harness/analytics.ts";

test("the Analytics Engine stand-in refuses what the SQL API refuses and takes what it takes", () => {
  assert.equal(
    analyticsRefusal("SELECT format('{}', blob1) AS x FROM metrics GROUP BY format('{}', blob1) LIMIT 1"),
    "in the GROUP BY clause you may only provide column names: format('{}', blob1)",
  );
  assert.equal(analyticsRefusal("SELECT toString(blob1) FROM metrics"), "unknown function call: TOSTRING");
  assert.equal(
    analyticsRefusal("SELEC blob1 FROM metrics"),
    "sql parser error: Expected an SQL statement, found: SELEC",
  );
  assert.equal(
    analyticsRefusal(
      "SELECT blob1 AS metric FROM (SELECT blob1, format('{}(,)', blob2) AS identity, sum(_sample_interval) AS w FROM metrics WHERE blob3 IN ('a', 'b') GROUP BY blob1, identity) GROUP BY metric ORDER BY metric LIMIT 10",
    ),
    null,
  );
});
