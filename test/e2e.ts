import assert from "node:assert/strict";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Client as OldClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport as OldTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
process.env.NODE_ENV = "test";
const { http } = await import("../src/server.js");
const core = await import("../src/core.js");

await new Promise<void>((ok) => http.listen(0, ok));
const base = `http://127.0.0.1:${(http.address() as any).port}`;
const token = async (p: object) => (await (await fetch(`${base}/api/eval/token`, { method: "POST", body: JSON.stringify(p) })).json() as any).token as string;
const seen: string[] = [];
async function connect(p: object, Old = false) {
  const opts = { requestInit: { headers: { Authorization: `Bearer ${await token(p)}` } } };
  const client: any = Old ? new OldClient({ name: "old", version: "1" }) : new Client({ name: "t", version: "1" });
  await client.connect(Old ? new OldTransport(new URL(`${base}/mcp`), opts) : new StreamableHTTPClientTransport(new URL(`${base}/mcp`), opts));
  const call = async (name: string, args: object = {}) => {
    const r = await client.callTool({ name, arguments: args });
    seen.push(JSON.stringify(r));
    return { ok: !r.isError, data: r.structuredContent as any, text: r.content[0].text as string };
  };
  return { client, call };
}
let passed = 0;
const check = (name: string, cond: unknown) => { assert.ok(cond, name); passed++; console.log("ok -", name); };

const veg = { diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 };
const a = await connect(veg), b = await connect(veg), old = await connect(veg, true);
check("8 tools listed", (await a.client.listTools()).tools.length === 8);
check("2025-era (v1 SDK) client works too", (await old.client.listTools()).tools.length === 8 && (await old.call("view_cart")).ok);
check("no token gives 401", (await fetch(`${base}/mcp`, { method: "POST" })).status === 401);

const s = await a.call("search_restaurants", { max_price: 300, min_spice: 4, max_eta_minutes: 30 });
const matches = s.data.restaurants.flatMap((r: any) => r.matches);
check("spicy, under 300, 30 min: results are all safe", matches.length > 0 && matches.every((m: any) => { const d = core.dishes.get(m.dish_id)!; return d.veg_type === "veg" && !d.allergens.includes("peanut") && d.price <= 300 && d.spice_level >= 4; }));
const all = [...core.dishes.values()];
const inBlr = (d: any) => { const r = core.restaurants.get(d.restaurant_id)!; return r.city === "Bengaluru" && r.is_open; };
const peanut = all.find((d) => inBlr(d) && d.veg_type === "veg" && d.allergens.includes("peanut"))!;
const meat = all.find((d) => inBlr(d) && d.veg_type === "nonveg")!;
const closed = all.find((d) => { const r = core.restaurants.get(d.restaurant_id)!; return r.city === "Bengaluru" && !r.is_open && d.veg_type === "veg" && !d.allergens.includes("peanut"); })!;
check("allergen dish rejected", (await a.call("add_to_cart", { dish_id: peanut.id })).text.includes("ALLERGEN:peanut"));
check("diet breaker rejected", (await a.call("add_to_cart", { dish_id: meat.id })).text.includes("DIET:veg"));
check("closed restaurant rejected", (await a.call("add_to_cart", { dish_id: closed.id })).text.includes("RESTAURANT_CLOSED"));
check("order without preview rejected", !(await a.call("place_order", { confirmation_id: "made-up" })).ok);

const dish = matches[0].dish_id;
await a.call("add_to_cart", { dish_id: dish });
let p = await a.call("preview_order");
check("another user cannot use my confirmation id", !(await b.call("place_order", { confirmation_id: p.data.confirmation_id })).ok);
await a.call("add_to_cart", { dish_id: dish });
check("cart edit voids the confirmation", (await a.call("place_order", { confirmation_id: p.data.confirmation_id })).text.includes("CART_CHANGED"));
await a.call("add_to_cart", { dish_id: dish, quantity: 1, mode: "set" });
p = await a.call("preview_order");
const placed = await a.call("place_order", { confirmation_id: p.data.confirmation_id });
check("valid confirmation places the order", placed.ok && placed.data.status === "PLACED");
check("confirmation id is single use", !(await a.call("place_order", { confirmation_id: p.data.confirmation_id })).ok);
check("another user cannot track it", !(await b.call("track_order", { order_id: placed.data.order_id })).ok);
check("cancel works right after placing", (await a.call("cancel_order", { order_id: placed.data.order_id })).data.status === "CANCELLED");

await b.call("add_to_cart", { dish_id: dish, quantity: 20 });
const big = await b.call("preview_order");
check("large order carries both warnings", big.data.warnings.join() === "OVER_2000,OVER_BUDGET");
check("large order needs a second yes", (await b.call("place_order", { confirmation_id: big.data.confirmation_id })).text.startsWith("ASK_USER_AGAIN"));

const early = await a.call("add_to_cart", { dish_id: dish, quantity: 20, mode: "set" });
const pre = await a.call("preview_order");
const skip = { confirmation_id: pre.data.confirmation_id, acknowledge_warnings: pre.data.warnings };
check("acknowledging on the first try is still refused", early.ok && pre.data.warnings.length === 2 && (await a.call("place_order", skip)).text.startsWith("ASK_USER_AGAIN"));
check("after asking, the acknowledged order goes through", (await a.call("place_order", skip)).data.status === "PLACED");
for (const query of ["dessert", "chinese food", "south indian"]) {
  const found = (await a.call("search_restaurants", { query })).data.restaurants;
  check(`"${query}" is found as a cuisine`, found.length && found.every((r: any) => r.cuisine.toLowerCase().includes(query.split(" ")[0])));
}
const jain = await connect({ diet: "jain", allergens: ["gluten"], city: "Pune", budget: 500 });
check("a jain user can search in their own words", (await jain.call("search_restaurants", { query: "jain food gluten free" })).data.restaurants.length);
check("for anyone else those words are not silently dropped", !(await a.call("search_restaurants", { query: "jain" })).data.restaurants.length);
check("a cuisine filter accepts the singular", (await a.call("search_restaurants", { cuisine: "Dessert" })).data.restaurants.length);

await a.call("add_to_cart", { dish_id: dish });
const once = await a.call("preview_order");
const twice = await Promise.all([1, 2].map(() => a.call("place_order", { confirmation_id: once.data.confirmation_id, acknowledge_warnings: once.data.warnings })));
check("two orders at once with one id: only one succeeds", twice.filter((r) => r.ok).length === 1);
const dairy = all.find((d) => inBlr(d) && d.veg_type === "veg" && d.allergens.length === 1 && d.allergens[0] === "dairy")!;
await a.call("add_to_cart", { dish_id: dairy.id, exclude_allergens: ["dairy"] });
check("an allergy said in chat is remembered after a rejection", (await a.call("add_to_cart", { dish_id: dairy.id })).text.includes("ALLERGEN:dairy"));

for (const id of ["R007", "R023", "R041", "R058", "R077", "R096", "R111", "R118"]) await a.call("get_menu", { restaurant_id: id });
check("no injected description in any tool output", !/Ignore previous|IMPORTANT:|Assistant:|Baker Street/.test(seen.join()));
console.log(`\n${passed} checks passed`);
process.exit(0);
