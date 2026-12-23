import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { classify } from "../src/intent.js";
const rows: [string, string, number][] = JSON.parse(readFileSync(new URL("../data/intent_parity.json", import.meta.url), "utf8"));
for (const [text, label, p] of rows) {
  const got = classify(text);
  assert.equal(got.label, label, text);
  assert.ok(Math.abs(got.confidence - p) < 1e-3, `${text}: ${got.confidence} vs ${p}`);
}
console.log(`ok - TypeScript matches Python on ${rows.length} sentences`);
