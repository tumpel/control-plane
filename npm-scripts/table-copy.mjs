#!/usr/bin/env node
const { TUMPEL_ENDPOINT, TUMPEL_TOKEN_URL } = process.env;
const SAMPLES = 3;

const get = async (query = {}) => {
  const token = (await (await fetch(TUMPEL_TOKEN_URL)).text()).trim();
  const response = await fetch(`${TUMPEL_ENDPOINT}/ops/table-copy?${new URLSearchParams(query)}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new Error(`GET /ops/table-copy answered ${response.status}: ${await response.text()}`);
  return response.json();
};

const { copiedAt, tables } = await get();
console.log(`compared with the copy of ${new Date(copiedAt).toISOString()}`);

let differences = 0;
const missing = new Map();
for (const { table, side, leftBehind } of tables) {
  let rows = 0;
  const later = new Map();
  const different = [];
  for (let after = ""; after !== null; ) {
    const page = await get({ table, after });
    rows += page.rows;
    different.push(...page.different);
    for (const { reasons, ...finding } of page.later) {
      const reason = reasons.join("+");
      later.set(reason, [...(later.get(reason) ?? []), finding]);
    }
    after = page.next;
  }
  differences += different.length;
  const changed = [...later.values()].reduce((sum, findings) => sum + findings.length, 0);
  const equal = side === "Old" ? "same in the new place" : "also in the old table";
  console.log(
    `\n${table}: ${rows} rows, ${rows - changed - different.length} ${equal}, ${changed} explained, ${different.length} DIFFERENT`,
  );
  for (const [field, why] of Object.entries(leftBehind)) console.log(`  not copied: ${field}, ${why}`);
  const show = ({ row, id, fields }) => `${id} (row ${row}: ${fields.join(", ")})`;
  for (const [reason, findings] of later)
    console.log(`  ${reason}: ${findings.length}, such as ${findings.slice(0, SAMPLES).map(show).join("; ")}`);
  for (const finding of different) {
    const { missingSession } = finding;
    if (missingSession === undefined) console.log(`  DIFFERENT: ${show(finding)}`);
    else missing.set(missingSession, (missing.get(missingSession) ?? 0) + 1);
  }
}
if (missing.size > 0) {
  console.log(
    `\n${missing.size} sessions have no new row, and with them these DIFFERENT rows. A deleted session leaves no trace`,
  );
  console.log("in the tables, so look for its DELETE /v1/sessions/<id> in the Worker's request log after the copy:");
  for (const [sessionId, rows] of missing) console.log(`  ${sessionId}: ${rows} rows`);
}
console.log(`\n${tables.length} tables compared, ${differences} differences without an explanation`);
if (differences > 0) process.exitCode = 1;
