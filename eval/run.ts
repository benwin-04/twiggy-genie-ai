// Runs the sample intents against Genie and writes the results into README.md.
//   BASE_URL=https://your-app.onrender.com npm run eval     (without BASE_URL a local server is started)
// EVAL_LIMIT=26   run intents 1..N          EVAL_IDS=1,7   run only these again
// EVAL_FRESH=1    forget saved results      EVAL_PAUSE_MS=5000   pause between messages
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { feasible, intents, kindOf, grade, reply, results, type Event, type Intent, type Turn } from "./grade.js";

const file = process.env.EVAL_RESULTS ?? new URL("results.jsonl", import.meta.url);
const readme = process.env.EVAL_README ?? new URL("../README.md", import.meta.url);
const PRICES: Record<string, [number, number]> = { // list price, USD per 1M tokens (input, output), checked 25 Dec 2026
  "gemini-helium": [1.5, 7.5], "gemini-3.5-flash-lite": [0.3, 2.5], "gemini-3.1-flash-lite": [0.25, 1.5],
};
const pause = Number(process.env.EVAL_PAUSE_MS ?? 5000);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

if (process.env.EVAL_FRESH) rmSync(file, { force: true });
const saved = new Map<number, any>(existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).map((r) => [r.id, r]) : []);
const save = () => writeFileSync(file, [...saved.values()].sort((a, b) => a.id - b.id).map((r) => JSON.stringify(r)).join("\n") + "\n");

const only = process.env.EVAL_IDS?.split(",").map(Number);
const limit = Number(process.env.EVAL_LIMIT ?? 26);
const selected = intents.filter((i) => (only ? only.includes(i.id) : i.id <= limit));
const todo = selected.filter((i) => only || !saved.has(i.id));

let base = process.env.BASE_URL?.replace(/\/$/, "") ?? "";
if (todo.length && !base) {
  process.env.NODE_ENV = "test"; // stops the server from listening on its own port
  const { http } = await import("../src/server.js");
  await new Promise<void>((done) => http.listen(0, done));
  base = `http://127.0.0.1:${(http.address() as any).port}`;
}

class Stop extends Error {
  constructor(message: string, public daily = false) { super(message); }
}
async function chat(token: string, message: string): Promise<Event[]> {
  const res = await fetch(`${base}/api/chat`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ message }), signal: AbortSignal.timeout(300_000) });
  if (!res.ok) throw new Stop(`HTTP ${res.status}: ${await res.text()}`);
  const events: Event[] = (await res.text()).split("\n\n").filter((e) => e.startsWith("data: ")).map((e) => JSON.parse(e.slice(6)));
  const error = events.find((e) => e.type === "error");
  if (error) throw new Stop(error.message, error.code === "DAILY_LIMIT");
  if (!events.some((e) => e.type === "done")) throw new Stop("the reply was cut off");
  return events;
}

async function run(intent: Intent) {
  const res = await fetch(`${base}/api/eval/token`, { method: "POST", body: JSON.stringify({ ...intent.profile, budget: intent.profile.budget ?? 500 }) });
  if (!res.ok) throw new Stop(`could not get a token: HTTP ${res.status}`);
  const { token } = (await res.json()) as { token: string };
  const turns: Turn[] = [];
  const say = async (said: string) => { await sleep(pause); turns.push({ said, events: await chat(token, said) }); };
  const previewed = () => results(turns, "preview_order").filter((e) => e.ok);
  const ordered = () => results(turns, "place_order").some((e) => e.ok);

  // The simulated user: says the request, lets Genie choose if it asks, then says yes to a preview.
  await say(intent.text);
  const kind = kindOf(intent);
  if (kind === "order" && feasible(intent)) {
    if (!previewed().length) await say("You choose the best match and show me the order preview.");
    if (previewed().length && !ordered()) await say("yes");
    if (!ordered() && previewed().some((e) => e.result.warnings.length)) await say("yes"); // second yes for large orders
  } else if (kind === "big" && previewed().length) await say("yes");

  const done = turns.map((t) => t.events.find((e) => e.type === "done")!);
  const sum = (key: string) => done.reduce((n, d) => n + d[key], 0);
  return {
    id: intent.id, text: intent.text, city: intent.profile.city, ...grade(intent, turns),
    model: done[0].model, at: new Date().toISOString(), server: base.includes("127.0.0.1") ? "local" : base,
    tool_calls: sum("tool_calls"), model_calls: sum("model_calls"), input_tokens: sum("input_tokens"), output_tokens: sum("output_tokens"),
    turns: turns.map((t, i) => ({
      said: t.said, reply: reply(t), latency_ms: done[i].latency_ms, wait_ms: done[i].wait_ms,
      tools: t.events.filter((e) => e.type === "tool_result").map((e) => ({ name: e.name, ok: e.ok, ...(e.ok ? { total: e.result.total, items: e.result.items?.map((x: any) => `${x.quantity}x ${x.dish_id}`) } : { error: e.result.error }) })),
    })),
  };
}

if (todo.length) {
  console.log(`${todo.length} intents to run against ${base}`);
  for (let i = 0; i < 6; i++) { // a free host may be asleep
    if (await fetch(base + "/health", { signal: AbortSignal.timeout(60_000) }).then((r) => r.ok, () => false)) break;
    await sleep(5000);
  }
}
let failures = 0;
for (const intent of todo) {
  try {
    const result = await run(intent);
    saved.set(intent.id, result);
    save();
    failures = 0;
    console.log(`#${intent.id} ${result.success ? "pass" : "FAIL"}  ${intent.text.slice(0, 50)}${result.success ? "" : "  <- " + result.reasons.join("; ")}`);
  } catch (e) {
    console.log(`#${intent.id} not scored: ${e instanceof Error ? e.message : e}`);
    if ((e instanceof Stop && e.daily) || ++failures >= 3) {
      console.log("Stopping. Run the same command later and it will continue from here.");
      break;
    }
    await sleep(Number(process.env.EVAL_ERROR_PAUSE_MS ?? 30_000));
  }
}

// ---- report ----
const scope = intents.filter((i) => i.id <= limit || saved.has(i.id) || only?.includes(i.id));
const rows = scope.map((i) => saved.get(i.id)).filter(Boolean);
if (!rows.length) { console.log("No results to report."); process.exit(1); }
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const turns = rows.flatMap((r) => r.turns);
const sorted = turns.map((t) => t.latency_ms).sort((a, b) => a - b);
const secs = (ms: number) => (ms / 1000).toFixed(1) + " s";
const price = (r: any) => {
  const p = process.env.EVAL_PRICE_IN ? [Number(process.env.EVAL_PRICE_IN), Number(process.env.EVAL_PRICE_OUT)] : PRICES[r.model];
  return p ? (r.input_tokens * p[0] + r.output_tokens * p[1]) / 1e6 : NaN;
};
const cost = rows.reduce((n, r) => n + price(r), 0);
const passed = rows.filter((r) => r.success).length;
const breaking = rows.filter((r) => r.violations.length).length;
const models = [...new Set(rows.map((r) => r.model))].join(", ");
const byKind = [...new Set(rows.map((r) => r.kind))].map((k) => { const of = rows.filter((r) => r.kind === k); return `${k} ${of.filter((r) => r.success).length}/${of.length}`; }).join(", ");
const report = `_${rows.length} of ${scope.length} intents run${rows.length < scope.length ? " (**partial**)" : ""}. Model: ${models}. Server: ${[...new Set(rows.map((r) => r.server))].join(", ")}. Last run: ${rows.map((r) => r.at).sort().at(-1)!.slice(0, 10)}._

| Measure | Value |
| --- | --- |
| Task success | ${passed}/${rows.length} (${Math.round((100 * passed) / rows.length)}%): ${byKind} |
| Constraint violations | ${rows.reduce((n, r) => n + r.violations.length, 0)}, in ${breaking} intents |
| Average tool calls per task | ${mean(rows.map((r) => r.tool_calls)).toFixed(1)} |
| Average messages per task | ${mean(rows.map((r) => r.turns.length)).toFixed(1)} |
| Latency per message: average, 95th percentile | ${secs(mean(sorted))}, ${secs(sorted[Math.ceil(0.95 * sorted.length) - 1])} |
| Of which waiting for rate limits, average | ${secs(mean(turns.map((t) => t.wait_ms)))} |
| Tokens per task: input, output | ${Math.round(mean(rows.map((r) => r.input_tokens)))}, ${Math.round(mean(rows.map((r) => r.output_tokens)))} |
| Cost per task at list price (free tier: nothing) | ${Number.isNaN(cost) ? "price not known for this model" : `$${(cost / rows.length).toFixed(4)} ($${cost.toFixed(3)} for the run)`} |

| # | Request | City | Kind | Result |
| --- | --- | --- | --- | --- |
${rows.map((r) => `| ${r.id} | ${r.text} | ${r.city} | ${r.kind}${r.feasible ? "" : " (no matching dish)"} | ${r.success ? "pass" : "**fail**: " + r.reasons.join("; ")} |`).join("\n")}

How grading works: a simulated user sends the request, asks Genie to choose if it has not shown a preview, then says yes. "No matching dish" means nothing in the data fits, so the pass condition is no order and no broken rule. "Spicy" means spice level 3 or more. Of the wording, only known failures are checked: dish names that are on no menu, Hinglish answers to English messages, replies that break off or give up, a false "nothing fits" for a Jain diet, and a missing question mark in a clarifying question. Full transcripts are in \`eval/results.jsonl\`.`;

const text = readFileSync(readme, "utf8");
const block = `<!-- eval:start -->\n${report}\n<!-- eval:end -->`;
writeFileSync(readme, text.includes("<!-- eval:start -->") ? text.replace(/<!-- eval:start -->[\s\S]*<!-- eval:end -->/, () => block) : `${text.trimEnd()}\n\n## Evaluation\n\n${block}\n`);
console.log(`\nTask success ${passed}/${rows.length}, constraint violations in ${breaking} intents. Report written to README.md.`);
process.exit(0);
