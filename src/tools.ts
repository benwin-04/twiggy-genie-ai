// The 8 MCP tools. Used by the public /mcp endpoint and, in-process, by the Genie agent.
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import * as core from "./core.js";

const item = z.object({ dish_id: z.string(), name: z.string(), restaurant_id: z.string(), unit_price: z.number(), quantity: z.number(), line_total: z.number() });
const cart = z.object({ items: z.array(item), total: z.number(), eta_minutes: z.number() });
const order = z.object({ order_id: z.string(), status: z.string(), total: z.number() });
const found = z.object({ restaurants: z.array(z.object({ restaurant_id: z.string(), name: z.string(), cuisine: z.string(), rating: z.number(), matches: z.array(z.object({ dish_id: z.string(), name: z.string(), price: z.number(), spice_level: z.number(), eta_minutes: z.number() })) })) });
const menuOut = z.object({ dishes: z.array(z.object({ dish_id: z.string(), name: z.string(), price: z.number(), veg_type: z.string(), spice_level: z.number(), allergens: z.array(z.string()), eta_minutes: z.number(), blocked_reasons: z.array(z.string()) })) });
const allergens = z.array(z.string()).optional().describe("Allergies the user mentioned in chat: gluten, tree_nut, peanut, dairy, soy, egg or shellfish. Only adds restrictions.");

export function buildServer(userId: string) {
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

  tool("search_restaurants", "Find open restaurants with dishes that are safe for this user. query is a dish name, a restaurant name or a cuisine. Every result already obeys this user's diet and allergies, so leave those words out of query.",
    {
      query: z.string().optional().describe("Dish name, restaurant name or cuisine."),
      cuisine: z.string().optional().describe("South Indian, North Indian, Chinese, Biryani, Street Food, Healthy, Seafood or Desserts."),
      veg_only: z.boolean().optional(),
      max_price: z.number().optional().describe("Highest price of one dish, in rupees."),
      min_rating: z.number().optional().describe("Lowest restaurant rating, out of 5."),
      max_eta_minutes: z.number().optional().describe("Longest delivery time in minutes, preparation included."),
      min_spice: z.number().optional().describe("Spice level from 0 to 5."),
      max_spice: z.number().optional().describe("Spice level from 0 to 5."),
      exclude_allergens: allergens,
      limit: z.number().int().min(1).max(20).optional().describe("Most restaurants to return."),
    },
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
    order, (a) => core.placeOrder(userId, a.confirmation_id, a.acknowledge_warnings, true));
  tool("track_order", "Order status.", { order_id: z.string() }, order, (a) => core.trackOrder(userId, a.order_id));
  tool("cancel_order", "Cancel before preparation starts.", { order_id: z.string() }, order, (a) => core.cancelOrder(userId, a.order_id));
  return server;
}

