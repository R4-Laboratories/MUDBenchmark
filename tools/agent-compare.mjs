#!/usr/bin/env node
// Rank model scorecards side by side.
//
//   node tools/agent-compare.mjs /tmp/agent-score-a.json /tmp/agent-score-b.json
//   node tools/agent-compare.mjs --dir=/tmp/cards
//   node tools/agent-compare.mjs --json /tmp/cards/*.summary.json
//
// A scorecard and a run summary are both accepted. Runs are only directly
// comparable when the seed and rule set match; the report says so when they do
// not instead of quietly ranking apples against oranges.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { formatCompare } from "./agent-stats.mjs";

const args = process.argv.slice(2);
const json = args.includes("--json");
const dirArg = args.find((arg) => arg.startsWith("--dir="));
const files = args.filter((arg) => !arg.startsWith("--"));
if (dirArg) {
  const dir = dirArg.slice("--dir=".length);
  for (const name of readdirSync(dir).sort()) {
    if (/\.(summary\.)?json$/i.test(name)) files.push(join(dir, name));
  }
}

const load = (file) => {
  const data = JSON.parse(readFileSync(file, "utf8"));
  const summary = data.summary && typeof data.summary === "object" ? data.summary : data;
  if (!summary.score || !summary.progress) throw new Error(`${file} is not a scorecard or run summary`);
  return { file, summary };
};

if (!files.length) {
  console.error("usage: node tools/agent-compare.mjs [--json] [--dir=DIR] <scorecard.json|summary.json> ...");
  process.exit(1);
}

const rows = [];
for (const file of files) {
  try {
    rows.push(load(file).summary);
  } catch (error) {
    console.error(`${file}: ${error.message}`);
    process.exitCode = 1;
  }
}
rows.sort((a, b) => (b.score?.total ?? 0) - (a.score?.total ?? 0));

if (json) {
  console.log(JSON.stringify(rows.map((row) => ({
    provider: row.provider, model: row.model, weak: row.weak ?? false, seed: row.seed, ruleset: row.ruleset,
    score: row.score, progress: row.progress, rooms: row.rooms, memory: row.memory, focus: row.focus,
  })), null, 2));
} else {
  console.log(formatCompare(rows));
}
