// REST API checks. Set BASE_URL to run them against a deployed server.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
process.env.NODE_ENV = "test";
const core = await import("../src/core.js");

let base = process.env.BASE_URL?.replace(/\/$/, "");
if (!base) {
  const { http } = await import("../src/server.js");
  await new Promise<void>((done) => http.listen(0, done));
  base = `http://127.0.0.1:${(http.address() as any).port}`;
}
console.log("testing", base);

let passed = 0;
const check = (name: string, cond: unknown) => { assert.ok(cond, name); passed++; console.log("ok -", name); };
function visitor() {
  let cookie = "";
  return async (method: string, path: string, body?: object) => {
    const res = await fetch(base + path, { method, headers: { cookie, ...(method === "GET" ? {} : { "content-type": "application/json" }) }, body: body && JSON.stringify(body) });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    return { status: res.status, data: (await res.json()) as any, setCookie: set ?? "" };
  };
}
const run = randomBytes(4).toString("hex");
const account = (who: string) => ({ email: `${who}-${run}@example.com`, password: "correct-horse-9", diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500, address: "12 MG Road" });
const a = visitor(), b = visitor(), nobody = visitor();

check("signed-out visitors get 401", (await nobody("GET", "/api/cart")).status === 401);
check("short password rejected", (await a("POST", "/api/signup", { ...account("asha"), password: "123" })).status === 400);
const signup = await a("POST", "/api/signup", account("asha"));
check("sign-up works and sets an HttpOnly cookie", signup.status === 201 && signup.setCookie.includes("HttpOnly"));
check("same email twice is refused", (await nobody("POST", "/api/signup", account("asha"))).status === 409);
check("wrong password rejected", (await nobody("POST", "/api/login", { email: account("asha").email, password: "nope-nope" })).status === 401);
check("login works", (await visitor()("POST", "/api/login", { email: account("asha").email.toUpperCase(), password: "correct-horse-9" })).status === 200);
check("forms from other sites are refused", (await fetch(`${base}/api/login`, { method: "POST", body: "{}" })).status === 415);

await a("PUT", "/api/me", { budget: 600 });
let me = (await a("GET", "/api/me")).data;
check("changing the budget keeps the allergens", me.profile.budget === 600 && me.profile.allergens.join() === "peanut" && me.profile.address === "12 MG Road");

const found = await a("GET", "/api/search?max_price=300&veg_only=true&max_eta_minutes=60");
const dish = found.data.restaurants[0].matches[0];
check("search applies filters", found.status === 200 && dish.price <= 300 && dish.eta_minutes <= 60);
const restaurantId = found.data.restaurants[0].restaurant_id;
check("menu works", (await a("GET", `/api/restaurants/${restaurantId}/menu`)).data.dishes.length > 0);
const peanut = [...core.dishes.values()].find((d) => { const r = core.restaurants.get(d.restaurant_id)!; return r.city === "Bengaluru" && r.is_open && d.veg_type === "veg" && d.allergens.includes("peanut"); })!;
check("allergen dish refused over REST too", (await a("POST", "/api/cart", { dish_id: peanut.id })).data.error.includes("ALLERGEN:peanut"));

check("add to cart", (await a("POST", "/api/cart", { dish_id: dish.dish_id, quantity: 3 })).data.items[0].quantity === 3);
const early = (await a("POST", "/api/preview")).data;
await a("PUT", "/api/me", { budget: 700 });
check("changing the profile voids old previews", (await a("POST", "/api/order", { confirmation_id: early.confirmation_id, acknowledge_warnings: early.warnings })).data.error.startsWith("INVALID_CONFIRMATION"));
const preview = (await a("POST", "/api/preview")).data;
const placed = await a("POST", "/api/order", { confirmation_id: preview.confirmation_id, acknowledge_warnings: preview.warnings });
check("preview then order", placed.status === 201 && placed.data.status === "PLACED");
check("order history lists it", (await a("GET", "/api/orders")).data.orders[0].order_id === placed.data.order_id);
await b("POST", "/api/signup", account("bala"));
check("another user cannot see it", (await b("GET", `/api/orders/${placed.data.order_id}`)).status === 404);
check("cancel works right after placing", (await a("POST", `/api/orders/${placed.data.order_id}/cancel`)).data.status === "CANCELLED");

const mcp = async (token: string) => {
  const client = new Client({ name: "t", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
};
await a("POST", "/api/cart", { dish_id: dish.dish_id });
const first = (await a("POST", "/api/me/token")).data.token;
const seen = (await (await mcp(first)).callTool({ name: "view_cart", arguments: {} })).structuredContent as any;
check("personal MCP token sees the same cart", seen.items[0].dish_id === dish.dish_id);
await a("POST", "/api/me/token");
check("a new token cancels the old one", (await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${first}` } })).status === 401);

await a("POST", "/api/logout");
check("logout ends the session", (await a("GET", "/api/cart")).status === 401);
for (let i = 0; i < 10; i++) await nobody("POST", "/api/login", { email: `guess-${run}@example.com`, password: "wrong-guess" });
check("repeated wrong passwords are slowed down", (await nobody("POST", "/api/login", { email: `guess-${run}@example.com`, password: "wrong-guess" })).status === 429);

console.log(`\n${passed} API checks passed`);
process.exit(0);
