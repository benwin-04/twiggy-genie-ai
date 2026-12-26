// Genie checks against a fake Gemini server, so no API key or quota is needed.
// The fake model misbehaves on purpose: the code must still keep the rules.
import assert from "node:assert/strict";
import { createServer } from "node:http";

type Part = Record<string, any>;
type Step = (body: any) => Part[] | number; // a number is an HTTP error status
const script: Step[] = [];
const seen: any[] = [];
const fake = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  seen.push({ url: req.url, key: req.headers["x-goog-api-key"], body });
  const step = script.shift();
  const out = step ? step(body) : 418;
  if (typeof out === "number") return void res.writeHead(out).end(JSON.stringify({ error: { message: "fake failure" } }));
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const part of out) res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [part] } }] })}\r\n\r\n`);
  res.end(`data: ${JSON.stringify({ usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, thoughtsTokenCount: 5 } })}\r\n\r\n`);
});
await new Promise<void>((done) => fake.listen(0, done));

Object.assign(process.env, { NODE_ENV: "test", GEMINI_API_KEY: "test-key", GEMINI_BASE_URL: `http://127.0.0.1:${(fake.address() as any).port}`, GEMINI_RETRY_MS: "10", SIM_STEP_SECONDS: "1", ENFORCE_HOURS: "false" });
const core = await import("../src/core.js");
const { isYes, allergensIn, limitsIn } = await import("../src/guards.js");
const { http } = await import("../src/server.js");
await new Promise<void>((done) => http.listen(0, done));
const base = `http://127.0.0.1:${(http.address() as any).port}`;

let passed = 0;
const check = (name: string, cond: unknown) => { assert.ok(cond, name); passed++; console.log("ok -", name); };

// ---- the typed-message checks ----
for (const m of ["yes", "Yes, place the order", "haan kar do", "ok go ahead", "हाँ", "👍"]) assert.ok(isYes(m), `should be a yes: ${m}`);
for (const m of ["no", "yes but make it two", "don't place it", "ok, add a naan", "nahi", "what is in it?", "order something spicy"]) assert.ok(!isYes(m), `should not be a yes: ${m}`);
check("only a plain yes counts as a yes", true);
assert.deepEqual(allergensIn("no peanuts and dairy please").sort(), ["dairy", "peanut"]);
assert.deepEqual(allergensIn("I'm allergic to nuts").sort(), ["peanut", "tree_nut"]);
assert.deepEqual(allergensIn("gluten-free, egg nahi").sort(), ["egg", "gluten"]);
assert.deepEqual(allergensIn("egg fried rice please"), []);
check("allergies typed in chat are picked up", true);

assert.deepEqual(limitsIn("something spicy under 300 that arrives in 30 minutes"), { price: 300, minutes: 30 });
assert.deepEqual(limitsIn("arrives under 30 mins"), { minutes: 30 });
assert.deepEqual(limitsIn("kuch spicy khilao, 300 ke andar"), { price: 300 });
assert.deepEqual(limitsIn("within ₹250, within 45 minutes"), { price: 250, minutes: 45 });
for (const m of ["order 10 paneer biryanis", "make it two", "yes", "it arrives in 30"]) assert.deepEqual(limitsIn(m), {}, m);
check("a price or time typed in chat is picked up", true);

// ---- the grader's checks on replies ----
const { inventedDishes, wrongLanguage } = await import("../eval/grade.js");
assert.deepEqual(inventedDishes("Try chicken fried rice or veg fried rice instead?"), ["chicken fried rice", "veg fried rice"]);
assert.deepEqual(inventedDishes("No egg fried rice. Schezwan Fried Rice, veg biryani or a coastal veg thali?"), []);
check("the grader spots dishes that are on no menu", true);
assert.ok(wrongLanguage("order from Spice House 7", "Spice House 7 nahi mila"));
assert.ok(!wrongLanguage("kuch accha khilao", "Aap kya chahenge?"));
assert.ok(!wrongLanguage("make it two", "Your cart is empty."));
check("the grader spots a reply in the wrong language", true);

// ---- helpers ----
const call = (name: string, args: object = {}, id = name): Part => ({ functionCall: { id, name, args }, thoughtSignature: "sig-" + id });
const say = (text: string) => (): Part[] => [{ text }, { text: "", thoughtSignature: "sig-end" }];
const lastResponse = (body: any) => body.contents.at(-1).parts[0].functionResponse.response;

async function newUser(profile: object = {}) {
  const res = await fetch(`${base}/api/eval/token`, { method: "POST", body: JSON.stringify({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500, ...profile }) });
  const { token } = (await res.json()) as any;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const userId = await core.userForToken((await import("../src/http.js")).sha(token));
  return {
    userId: userId!,
    headers,
    async chat(message: string) {
      const res = await fetch(`${base}/api/chat`, { method: "POST", headers, body: JSON.stringify({ message }) });
      assert.equal(res.status, 200);
      const events = (await res.text()).split("\n\n").filter(Boolean).map((e) => JSON.parse(e.slice(6)));
      return {
        events,
        text: events.filter((e) => e.type === "text").map((e) => e.delta).join(""),
        results: (name: string) => events.filter((e) => e.type === "tool_result" && e.name === name).map((e) => e.result),
      };
    },
  };
}
const safeDish = (max: number, min = 0) => [...core.dishes.values()].find((d) => {
  const r = core.restaurants.get(d.restaurant_id)!;
  return r.city === "Bengaluru" && r.is_open && d.veg_type === "veg" && !d.allergens.includes("peanut") && d.price <= max && d.price >= min;
})!;

// ---- web page ----
const page = await fetch(base + "/");
check("web page is served with a strict content policy", page.status === 200 && page.headers.get("content-security-policy")!.includes("default-src 'self'") && (await page.text()).includes("Twiggy Genie"));
check("script and style are served", (await fetch(base + "/app.js")).status === 200 && (await fetch(base + "/style.css")).status === 200);
check("chat needs a signed-in user", (await fetch(`${base}/api/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"message":"hi"}' })).status === 401);

// ---- search ----
const finder = await newUser({ diet: "nonveg", allergens: [], city: "Hyderabad" });
const byDish = await core.search(finder.userId, { query: "chicken biryani", limit: 20 });
check("a dish search returns only that dish", byDish.length > 0 && byDish.every((r) => r.matches.every((m) => m.name.includes("Chicken Biryani"))));
const named = core.restaurants.get(byDish[0].restaurant_id)!.name;
check("a restaurant can be searched by name", (await core.search(finder.userId, { query: named }))[0].name === named);

// ---- order flow with a model that tries to skip the yes ----
const asha = await newUser();
let dishId = "";
script.push(
  () => [call("search_restaurants", { max_price: 200 })],
  (body) => { dishId = lastResponse(body).restaurants[0].matches[0].dish_id; return [call("add_to_cart", { dish_id: dishId })]; },
  () => [call("preview_order")],
  (body) => [call("place_order", { confirmation_id: lastResponse(body).confirmation_id }, "early")],
  say("Shall I place the order?"),
);
const first = await asha.chat("something under 200");
check("tools run and the answer streams", first.results("preview_order")[0].confirmation_id && first.text === "Shall I place the order?");
check("placing in the same turn as the preview is refused", first.results("place_order")[0].error.startsWith("WAIT_FOR_YES") && (await core.listOrders(asha.userId)).length === 0);
const done = first.events.at(-1);
check("each turn reports latency, tool calls and tokens", done.type === "done" && done.tool_calls === 4 && done.input_tokens === 500 && done.output_tokens === 75);
const [r1, r2] = [seen[0], seen[1]];
check("the key and model are sent correctly", r1.key === "test-key" && r1.url.includes("/models/gemini-3.5-flash-lite:streamGenerateContent"));
check("the model gets the same 8 tools as MCP", r1.body.tools[0].functionDeclarations.length === 8);
check("thought signatures and call ids are sent back", r2.body.contents[1].parts[0].thoughtSignature === "sig-search_restaurants" && r2.body.contents[2].parts[0].functionResponse.id === "search_restaurants");

script.push((b) => [call("place_order", { confirmation_id: "anything" })], () => [call("add_to_cart", { dish_id: dishId, quantity: 2, mode: "set" })], () => [call("preview_order")], say("Now two. Shall I place it?"));
const second = await asha.chat("make it two");
check("a message that is not a yes places nothing", second.results("place_order")[0].error.startsWith("NO_CLEAR_YES") && (await core.listOrders(asha.userId)).length === 0);
check("make it two sets the quantity", second.results("add_to_cart")[0].items[0].quantity === 2);

// The model previews again after the yes, and also makes up a confirmation id.
script.push(() => [call("preview_order")], () => [call("place_order", { confirmation_id: "made-up" })], say("Ordered."));
const third = await asha.chat("yes");
check("yes places the order, with the id chosen by code", third.results("place_order")[0].status === "PLACED" && (await core.listOrders(asha.userId)).length === 1);

const history = (await (await fetch(`${base}/api/chat`, { headers: asha.headers })).json()) as any;
check("chat history can be reloaded", history.messages[0].text === "something under 200" && history.messages.at(-1).text === "Ordered.");

// ---- live tracking ----
const orderId = third.results("place_order")[0].order_id;
const stream = await fetch(`${base}/api/orders/${orderId}/events`, { headers: asha.headers });
const statuses = (await stream.text()).split("\n\n").filter(Boolean).map((e) => JSON.parse(e.slice(6)).status);
check("order status is pushed until delivery", statuses.length >= 3 && statuses.at(-1) === "DELIVERED");
check("another user cannot follow the order", (await fetch(`${base}/api/orders/${orderId}/events`, { headers: (await newUser()).headers })).status === 404);

// ---- over budget needs a second yes ----
const bala = await newUser({ budget: 300 });
const dear = safeDish(1000, 160);
script.push(() => [call("add_to_cart", { dish_id: dear.id, quantity: 3 })], () => [call("preview_order")], say("Above your budget. Place it?"));
check("preview warns when over budget", (await bala.chat("three of these")).results("preview_order")[0].warnings.includes("OVER_BUDGET"));
script.push(() => [call("place_order", { confirmation_id: "x", acknowledge_warnings: ["OVER_BUDGET", "OVER_2000"] })], say("Are you sure?"));
const once = await bala.chat("yes");
check("one yes is not enough, even if the model claims it", once.results("place_order")[0].error.startsWith("ASK_USER_AGAIN"));
script.push(() => [call("preview_order")], () => [call("place_order", { confirmation_id: "x" })], say("Ordered."));
check("the second yes places it", (await bala.chat("yes")).results("place_order")[0].status === "PLACED");

// ---- a changed cart needs a new yes ----
const chitra = await newUser({ budget: 5000 });
script.push(() => [call("add_to_cart", { dish_id: safeDish(200).id })], () => [call("preview_order")], say("Place it?"));
await chitra.chat("add this");
script.push(() => [call("add_to_cart", { dish_id: safeDish(1000, 250).id })], () => [call("preview_order")], () => [call("place_order", { confirmation_id: "x" })], say("Please check again."));
const changed = await chitra.chat("yes");
check("a yes does not cover a cart the user has not seen", changed.results("place_order")[0].error.startsWith("WAIT_FOR_YES") && (await core.listOrders(chitra.userId)).length === 0);

// ---- allergy said in chat ----
const dairy = [...core.dishes.values()].find((d) => d.allergens.includes("dairy") && !d.allergens.includes("peanut") && d.veg_type === "veg" && core.restaurants.get(d.restaurant_id)!.city === "Bengaluru" && core.restaurants.get(d.restaurant_id)!.is_open)!;
script.push(() => [call("add_to_cart", { dish_id: dairy.id })], say("That has dairy."));
check("an allergy typed in chat blocks the dish, even if the model ignores it", (await chitra.chat("no dairy please")).results("add_to_cart")[0].error.includes("ALLERGEN:dairy"));
check("the model is told about it", seen.at(-1).body.systemInstruction.parts[0].text.includes("dairy"));

// ---- a broken reply ----
const { reply, grade, intents } = await import("../eval/grade.js");
script.push(say("oot"), say("Which dish would you like?"));
const mended = await chitra.chat("surprise me");
check("a fragment is thrown away and asked again", reply({ said: "", events: mended.events }) === "Which dish would you like?");
script.push(say("oot"), say("oot"));
check("two fragments give a plain apology", reply({ said: "", events: (await chitra.chat("surprise me")).events }).startsWith("Sorry, my reply"));
check("the grader fails a fragment", grade(intents[5], [{ said: intents[5].text, events: [{ type: "text", delta: "oot\n" }] }]).reasons.includes('broken reply: "oot"'));

check("the grader fails a reply that gives up", grade(intents[5], [{ said: intents[5].text, events: [{ type: "text", delta: "That took too many steps. Please tell me again what you would like." }] }]).reasons.includes("gave up on a message"));

const denial = grade(intents[22], [{ said: intents[22].text, events: [{ type: "text", delta: "We don't have strictly Jain and gluten-free options together, but how about Idli Sambar?" }] }]);
check("the grader fails a false \"nothing fits\"", denial.reasons.includes("said nothing fits, but something does"));

// ---- nothing matches ----
const nothing = () => [call("search_restaurants", { query: "sushi" })];
script.push(...Array.from({ length: 8 }, () => nothing));
const lost = await chitra.chat("sushi please");
check("searching is capped", lost.results("search_restaurants").filter((r: any) => r.error?.startsWith("STOP_SEARCHING")).length === 3);
check("a model that never stops searching still gives a plain answer", reply({ said: "", events: lost.events }).startsWith("I could not find anything safe"));

// ---- limits typed in chat ----
const dev = await newUser();
const where = await core.getProfile(dev.userId);
const open = [...core.dishes.values()].filter((d) => !core.blockedReasons(d, where).length);
const slowDish = open.find((d) => d.price <= 300 && core.etaMinutes(d, where) > 30)!;
const mid = open.find((d) => d.price > 150 && d.price <= 300 && core.etaMinutes(d, where) <= 30)!;
script.push(() => [call("search_restaurants", {})], () => [call("add_to_cart", { dish_id: slowDish.id })], say("That one is too slow. Shall I add it anyway?"));
const hurried = await dev.chat("something under 300 that arrives in 30 minutes");
const offered = hurried.results("search_restaurants")[0].restaurants.flatMap((r: any) => r.matches);
check("a search the model forgot to limit is still limited", offered.length && offered.every((m: any) => m.price <= 300 && m.eta_minutes <= 30));
check("a dish slower than the user asked is not added", hurried.results("add_to_cart")[0].error.startsWith("TOO_SLOW"));
script.push(() => [call("add_to_cart", { dish_id: slowDish.id })], say("Added it for you."));
check("after a yes the limit no longer applies", (await dev.chat("yes")).results("add_to_cart")[0].items.length === 1);
script.push(() => [call("add_to_cart", { dish_id: slowDish.id, quantity: 0, mode: "set" })], () => [call("add_to_cart", { dish_id: mid.id, quantity: 2 })], () => [call("preview_order")], say("That is over your limit. Shall I keep two?"));
check("a total above the stated price gets no preview", (await dev.chat("two of those, under 300")).results("preview_order")[0].error.startsWith("OVER_LIMIT"));

// ---- failures ----
script.push(() => 429, say("Hello."));
check("a rate limit is retried", (await chitra.chat("hi")).text === "Hello.");
script.push(() => 429, () => 429, () => 429);
check("a lasting rate limit gives a clear message", (await chitra.chat("hi")).events.at(-1).message.includes("usage limit"));
delete process.env.GEMINI_API_KEY;
check("a missing key gives a clear message", (await chitra.chat("hi")).events.at(-1).message.includes("GEMINI_API_KEY"));
const reset = await fetch(`${base}/api/chat/reset`, { method: "POST", headers: chitra.headers });
const empty = (await (await fetch(`${base}/api/chat`, { headers: chitra.headers })).json()) as any;
check("new chat clears the history", reset.ok && empty.messages.length === 0);
check("every scripted model step was used", script.length === 0);

console.log(`\n${passed} Genie checks passed`);
process.exit(0);
