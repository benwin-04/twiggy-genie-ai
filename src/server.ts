import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import * as z from "zod";
import * as core from "./core.js";

const item = z.object({ dish_id: z.string(), name: z.string(), restaurant_id: z.string(), unit_price: z.number(), quantity: z.number(), line_total: z.number() });
const cart = z.object({ items: z.array(item), total: z.number(), eta_minutes: z.number() });
const order = z.object({ order_id: z.string(), status: z.string(), total: z.number() });
const found = z.object({ restaurants: z.array(z.object({ restaurant_id: z.string(), name: z.string(), cuisine: z.string(), rating: z.number(), matches: z.array(z.object({ dish_id: z.string(), name: z.string(), price: z.number(), spice_level: z.number(), eta_minutes: z.number() })) })) });
const menuOut = z.object({ dishes: z.array(z.object({ dish_id: z.string(), name: z.string(), price: z.number(), veg_type: z.string(), spice_level: z.number(), allergens: z.array(z.string()), eta_minutes: z.number(), blocked_reasons: z.array(z.string()) })) });
const allergens = z.array(z.string()).optional().describe("Allergies the user mentioned in chat. Only adds restrictions.");

function buildServer(userId: string) {
  const server = new McpServer({ name: "twiggy", version: "1.0.0" });
  const tool = (name: string, description: string, input: z.ZodRawShape, output: z.ZodType, run: (args: any) => Promise<object>) =>
    server.registerTool(name, { description, inputSchema: z.object(input), outputSchema: output as any }, async (args: any) => {
      try {
        const data = (await run(args)) as Record<string, unknown>;
        return { content: [{ type: "text" as const, text: JSON.stringify(data) }], structuredContent: data };
      } catch (e) {
        if (!(e instanceof core.Rejected)) throw e;
        return { content: [{ type: "text" as const, text: e.message }], isError: true };
      }
    });

  tool("search_restaurants", "Find open restaurants with dishes that are safe for this user. Filters apply to dishes.",
    { query: z.string().optional(), cuisine: z.string().optional(), veg_only: z.boolean().optional(), max_price: z.number().optional(), min_rating: z.number().optional(), max_eta_minutes: z.number().optional(), min_spice: z.number().optional(), max_spice: z.number().optional(), exclude_allergens: allergens, limit: z.number().int().min(1).max(20).optional() },
    found, async (a) => ({ restaurants: await core.search(userId, a) }));
  tool("get_menu", "Full menu of one restaurant. Dishes with blocked_reasons cannot be ordered.", { restaurant_id: z.string() }, menuOut, async (a) => ({ dishes: await core.menu(userId, a.restaurant_id) }));
  tool("add_to_cart", "Add a dish, or set its quantity with mode=set (0 removes it).",
    { dish_id: z.string(), quantity: z.number().int().min(0).max(50).default(1), mode: z.enum(["add", "set"]).default("add"), exclude_allergens: allergens },
    cart, (a) => core.addToCart(userId, a.dish_id, a.quantity, a.mode, a.exclude_allergens));
  tool("view_cart", "Show the cart.", {}, cart, () => core.viewCart(userId));
  tool("preview_order", "Price the cart and get a confirmation id. Show this to the user and wait for a yes.", {},
    cart.extend({ confirmation_id: z.string(), expires_in_seconds: z.number(), warnings: z.array(z.string()) }), () => core.preview(userId));
  tool("place_order", "Place the order. Call only after the user has said yes to the preview.",
    { confirmation_id: z.string(), acknowledge_warnings: z.array(z.string()).optional().describe("Warning codes the user explicitly accepted after being asked again.") },
    order, (a) => core.placeOrder(userId, a.confirmation_id, a.acknowledge_warnings));
  tool("track_order", "Order status.", { order_id: z.string() }, order, (a) => core.trackOrder(userId, a.order_id));
  tool("cancel_order", "Cancel before preparation starts.", { order_id: z.string() }, order, (a) => core.cancelOrder(userId, a.order_id));
  return server;
}

const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const mcp = toNodeHandler(createMcpHandler((ctx) => buildServer(ctx.authInfo!.clientId)));
const profileInput = z.object({ diet: z.enum(["veg", "jain", "eggetarian", "nonveg"]), allergens: z.array(z.string()).default([]), city: z.string(), budget: z.number().positive().default(500) });

export const http = createServer(async (req, res) => {
  const path = (req.url ?? "/").split("?")[0];
  const json = (code: number, body: object, headers: Record<string, string> = {}) => res.writeHead(code, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
  try {
    if (path === "/api/eval/token" && req.method === "POST") {
      let raw = "";
      for await (const chunk of req) { raw += chunk; if (raw.length > 10_000) return json(413, { error: "too large" }); }
      const userId = await core.createUser(profileInput.parse(JSON.parse(raw)));
      const token = `tw_${randomBytes(24).toString("base64url")}`;
      await core.saveToken(sha(token), userId); // only the hash is stored
      return json(200, { token });
    }
    if (path === "/mcp") {
      const token = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
      const userId = token && (await core.userForToken(sha(token)));
      if (!userId) return json(401, { error: "invalid token" }, { "www-authenticate": "Bearer" });
      return mcp(Object.assign(req, { auth: { token, clientId: userId, scopes: [] } }), res);
    }
    if (path === "/health") return json(200, { ok: true, database_url_set: Boolean(process.env.DATABASE_URL) });
    return json(404, { error: "not found" });
  } catch (e) {
    if (e instanceof core.Rejected || e instanceof z.ZodError || e instanceof SyntaxError) return json(400, { error: e.message });
    console.error(e); // never send database errors to the caller
    return json(500, { error: "server error" });
  }
});
if (process.env.NODE_ENV !== "test") http.listen(Number(process.env.PORT ?? 3000), () => console.log("Twiggy MCP on /mcp"));
