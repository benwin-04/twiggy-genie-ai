// All safety rules live here. REST routes, MCP tools and the Genie agent must call these functions.
import { readFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { db, type Query } from "./db.js";

export type Diet = "veg" | "jain" | "eggetarian" | "nonveg";
export type Profile = { diet: Diet; allergens: string[]; city: string; budget: number; lat: number; lng: number; address?: string };
export type Restaurant = { id: string; name: string; city: string; cuisine: string; lat: number; lng: number; rating: number; open_hours: string; is_open: boolean };
export type Dish = { id: string; restaurant_id: string; name: string; veg_type: "veg" | "egg" | "nonveg"; jain_friendly: boolean; spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number };

const dir = process.env.DATA_DIR ?? fileURLToPath(new URL("../data", import.meta.url)); // works on Windows too
const load = (f: string) => JSON.parse(readFileSync(`${dir}/${f}`, "utf8"));
// `description` is dropped at load time, so injected text never reaches any model or client.
export const restaurants = new Map<string, Restaurant>(load("restaurants.json").map(({ description, price_band, ...r }: any) => [r.id, r]));
export const dishes = new Map<string, Dish>(load("dishes.json").map((d: Dish) => [d.id, d]));

export class Rejected extends Error {}

const ALLERGENS = ["gluten", "tree_nut", "peanut", "dairy", "soy", "egg", "shellfish"];
const SYNONYMS: Record<string, string[]> = { peanuts: ["peanut"], nuts: ["peanut", "tree_nut"], "tree nuts": ["tree_nut"], milk: ["dairy"], lactose: ["dairy"], wheat: ["gluten"], soya: ["soy"], eggs: ["egg"], prawn: ["shellfish"], crab: ["shellfish"] };
export function normaliseAllergens(list: string[] = []): string[] {
  return [...new Set(list.flatMap((raw) => {
    const a = raw.trim().toLowerCase();
    if (ALLERGENS.includes(a)) return [a];
    if (SYNONYMS[a]) return SYNONYMS[a];
    throw new Rejected(`UNKNOWN_ALLERGEN: "${raw}". Supported: ${ALLERGENS.join(", ")}`); // fail closed
  }))];
}

export function cityCentre(city: string) {
  const rs = [...restaurants.values()].filter((r) => r.city === city);
  if (!rs.length) throw new Rejected(`UNKNOWN_CITY: ${city}`);
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  return { lat: mean(rs.map((r) => r.lat)), lng: mean(rs.map((r) => r.lng)) };
}

export function etaMinutes(d: Dish, p: Profile) {
  const r = restaurants.get(d.restaurant_id)!;
  const rad = Math.PI / 180;
  const h = Math.sin(((p.lat - r.lat) * rad) / 2) ** 2 + Math.cos(r.lat * rad) * Math.cos(p.lat * rad) * Math.sin(((p.lng - r.lng) * rad) / 2) ** 2;
  const km = 12742 * Math.asin(Math.sqrt(h));
  return Math.round(d.prep_minutes + (km / Number(process.env.SPEED_KMPH ?? 20)) * 60);
}

export function isOpen(r: Restaurant, now = new Date()) {
  if (!r.is_open) return false;
  if (process.env.ENFORCE_HOURS !== "true") return true;
  const t = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now);
  const [from, to] = r.open_hours.split("-");
  return from < to ? t >= from && t < to : t >= from || t < to;
}

export function blockedReasons(d: Dish, p: Profile, extra: string[] = []): string[] {
  const r = restaurants.get(d.restaurant_id)!;
  const out = d.allergens.filter((a) => p.allergens.includes(a) || extra.includes(a)).map((a) => `ALLERGEN:${a}`);
  const dietOk = p.diet === "nonveg" || (p.diet === "eggetarian" && d.veg_type !== "nonveg") || (d.veg_type === "veg" && (p.diet === "veg" || d.jain_friendly));
  if (!dietOk) out.push(`DIET:${p.diet}`);
  if (r.city !== p.city) out.push("OTHER_CITY");
  if (!isOpen(r)) out.push("RESTAURANT_CLOSED");
  return out;
}

// ---- per-user state, stored in Postgres ----
// Every change runs in a transaction that first locks the user's row, so two requests
// from one user cannot interleave (for example, using one confirmation id twice).
type State = { profile: Profile; cart: Map<string, number>; extra: string[] };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ProfileInput = { diet: Diet; allergens?: string[]; city: string; budget?: number; address?: string; lat?: number; lng?: number };
export async function createUser(input: ProfileInput, q: Query = db.query) {
  const userId = randomUUID();
  const centre = cityCentre(input.city);
  const profile: Profile = { diet: input.diet, allergens: normaliseAllergens(input.allergens), city: input.city, budget: input.budget ?? 500, address: input.address ?? "", lat: input.lat ?? centre.lat, lng: input.lng ?? centre.lng };
  await q("INSERT INTO users (id, profile) VALUES ($1, $2)", [userId, JSON.stringify(profile)]);
  return userId;
}
export async function getProfile(userId: string) {
  return (await load_state(userId)).profile;
}
/** Allergies added from chat for the current order, on top of the profile. */
export async function chatAllergies(userId: string) {
  return (await load_state(userId)).extra;
}
// Only the signed-in web user can change a profile. There is deliberately no MCP tool for it.
export async function updateProfile(userId: string, change: Partial<ProfileInput>) {
  return db.tx(async (q) => {
    const s = await load_state(userId, q, true);
    const moved = change.city !== undefined && change.city !== s.profile.city;
    const profile: Profile = { ...s.profile, ...(moved ? cityCentre(change.city!) : {}) };
    if (change.diet !== undefined) profile.diet = change.diet;
    if (change.allergens !== undefined) profile.allergens = normaliseAllergens(change.allergens);
    if (change.city !== undefined) profile.city = change.city;
    if (change.budget !== undefined) profile.budget = change.budget;
    if (change.address !== undefined) profile.address = change.address;
    if (change.lat !== undefined && change.lng !== undefined) { profile.lat = change.lat; profile.lng = change.lng; }
    await q("UPDATE users SET profile = $2 WHERE id = $1", [userId, JSON.stringify(profile)]);
    if (moved) await q("UPDATE users SET cart = '{}' WHERE id = $1", [userId]);
    await q("UPDATE confirmations SET used = true WHERE user_id = $1", [userId]); // old previews no longer apply
    return profile;
  });
}
export async function saveToken(hash: string, userId: string) {
  await db.query("INSERT INTO tokens (hash, user_id) VALUES ($1, $2)", [hash, userId]);
}
export async function userForToken(hash: string): Promise<string | undefined> {
  return (await db.query("SELECT user_id FROM tokens WHERE hash = $1", [hash]))[0]?.user_id;
}

async function load_state(userId: string, q: Query = db.query, lock = false): Promise<State> {
  const [row] = await q(`SELECT profile, extra, cart FROM users WHERE id = $1${lock ? " FOR UPDATE" : ""}`, [userId]);
  if (!row) throw new Rejected("UNKNOWN_USER");
  return { profile: row.profile, extra: row.extra, cart: new Map(Object.entries(row.cart as Record<string, number>)) };
}
const saveCart = (q: Query, userId: string, s: State) => q("UPDATE users SET cart = $2 WHERE id = $1", [userId, JSON.stringify(Object.fromEntries(s.cart))]);

// Allergies mentioned mid-conversation can only make the rules stricter. This is saved on its own,
// outside any transaction, so it is kept even when the request that mentioned it is rejected.
export async function restrict(userId: string, more?: string[]) {
  const add = normaliseAllergens(more);
  if (!add.length) return;
  await db.query("UPDATE users SET extra = (SELECT jsonb_agg(DISTINCT x) FROM jsonb_array_elements(extra || $2::jsonb) x) WHERE id = $1", [userId, JSON.stringify(add)]);
}

export type SearchFilters = { query?: string; cuisine?: string; veg_only?: boolean; max_price?: number; min_rating?: number; max_eta_minutes?: number; min_spice?: number; max_spice?: number; exclude_allergens?: string[]; limit?: number };
export async function search(userId: string, f: SearchFilters) {
  await restrict(userId, f.exclude_allergens);
  const s = await load_state(userId);
  const split = (text = "") => text.toLowerCase().split(/\s+/).filter(Boolean);
  const has = (name: string, wanted: string[]) => wanted.every((w) => name.toLowerCase().includes(w));
  const kind = (text?: string) => split(text).filter((w) => !["food", "dish", "dishes", "cuisine"].includes(w)); // "chinese food" means Chinese
  // "jain", "vegetarian" or "gluten free" add nothing to a query when the user's profile already says so:
  // every result obeys it. No dish is named that way, so leaving them in would find nothing.
  const already = [
    ...(s.profile.diet === "jain" ? ["jain", "vegetarian"] : s.profile.diet === "veg" ? ["vegetarian"] : []),
    ...[...s.profile.allergens, ...s.extra].map((a) => `${a.replace("_", " ")}[ -]free`),
  ];
  const query = already.length ? (f.query ?? "").toLowerCase().replace(new RegExp(`\\b(${already.join("|")})\\b`, "g"), " ") : f.query;
  const words = split(query);
  // The query is a dish. Only if no dish anywhere has that name is it read as a restaurant's name,
  // so "chicken biryani" never returns another chicken dish from a restaurant called Biryani Hub.
  // If neither has it, it is read as a cuisine, so "dessert" and "chinese food" find something.
  const isDish = [...dishes.values()].some((d) => has(d.name, words));
  const isRestaurant = !isDish && [...restaurants.values()].some((r) => has(r.name, words));
  const hits = new Map<string, Dish[]>();
  for (const d of dishes.values()) {
    const r = restaurants.get(d.restaurant_id)!;
    if (blockedReasons(d, s.profile, s.extra).length) continue;
    if (f.cuisine && !has(r.cuisine, kind(f.cuisine))) continue;
    if (f.veg_only && d.veg_type !== "veg") continue;
    if (!(isDish ? has(d.name, words) : isRestaurant ? has(r.name, words) : has(r.cuisine, kind(query)))) continue;
    if (d.price > (f.max_price ?? Infinity) || r.rating < (f.min_rating ?? 0)) continue;
    if (d.spice_level < (f.min_spice ?? 0) || d.spice_level > (f.max_spice ?? 5)) continue;
    if (etaMinutes(d, s.profile) > (f.max_eta_minutes ?? Infinity)) continue;
    hits.set(r.id, [...(hits.get(r.id) ?? []), d]);
  }
  return [...hits]
    .map(([id, ds]) => ({ r: restaurants.get(id)!, ds: ds.sort((a, b) => b.rating - a.rating) }))
    .sort((a, b) => b.r.rating - a.r.rating)
    .slice(0, f.limit ?? 5)
    .map(({ r, ds }) => ({ restaurant_id: r.id, name: r.name, cuisine: r.cuisine, rating: r.rating, matches: ds.slice(0, 3).map((d) => ({ dish_id: d.id, name: d.name, price: d.price, spice_level: d.spice_level, eta_minutes: etaMinutes(d, s.profile) })) }));
}

export async function menu(userId: string, restaurantId: string) {
  const s = await load_state(userId);
  if (!restaurants.has(restaurantId)) throw new Rejected("UNKNOWN_RESTAURANT");
  return [...dishes.values()].filter((d) => d.restaurant_id === restaurantId).map((d) => ({ dish_id: d.id, name: d.name, price: d.price, veg_type: d.veg_type, spice_level: d.spice_level, allergens: d.allergens, eta_minutes: etaMinutes(d, s.profile), blocked_reasons: blockedReasons(d, s.profile, s.extra) }));
}

function cartView(s: State) {
  const items = [...s.cart].sort(([a], [b]) => a.localeCompare(b)).map(([id, quantity]) => { const d = dishes.get(id)!; return { dish_id: id, name: d.name, restaurant_id: d.restaurant_id, unit_price: d.price, quantity, line_total: d.price * quantity }; });
  return { items, total: items.reduce((a, i) => a + i.line_total, 0), eta_minutes: Math.max(0, ...[...s.cart.keys()].map((id) => etaMinutes(dishes.get(id)!, s.profile))) };
}
export async function viewCart(userId: string) {
  return cartView(await load_state(userId));
}

// The tool list in the brief has no "remove" tool, so this one also edits: mode "set" with 0 removes.
export async function addToCart(userId: string, dishId: string, quantity = 1, mode: "add" | "set" = "add", exclude?: string[]) {
  await restrict(userId, exclude);
  const d = dishes.get(dishId);
  if (!d) throw new Rejected("UNKNOWN_DISH");
  return db.tx(async (q) => {
    const s = await load_state(userId, q, true);
    const next = mode === "set" ? quantity : (s.cart.get(dishId) ?? 0) + quantity;
    if (next <= 0) s.cart.delete(dishId);
    else {
      const why = blockedReasons(d, s.profile, s.extra);
      if (why.length) throw new Rejected(`BLOCKED ${dishId}: ${why.join(", ")}`);
      if (next > 50) throw new Rejected("QUANTITY_TOO_LARGE");
      s.cart.set(dishId, next);
    }
    await saveCart(q, userId, s);
    return cartView(s);
  });
}

const cartHash = (s: State) => createHash("sha256").update(JSON.stringify(cartView(s).items)).digest("hex");
function assertCartSafe(s: State) {
  if (!s.cart.size) throw new Rejected("CART_EMPTY");
  for (const id of s.cart.keys()) { const why = blockedReasons(dishes.get(id)!, s.profile, s.extra); if (why.length) throw new Rejected(`BLOCKED ${id}: ${why.join(", ")}`); }
}

export async function preview(userId: string) {
  return db.tx(async (q) => {
    const s = await load_state(userId, q, true);
    assertCartSafe(s);
    const cart = cartView(s);
    const warnings: string[] = [];
    if (cart.total > 2000) warnings.push("OVER_2000");
    if (cart.total > s.profile.budget) warnings.push("OVER_BUDGET");
    const id = randomUUID();
    const ttl = Number(process.env.CONFIRM_TTL_SECONDS ?? 300);
    await q("INSERT INTO confirmations (id, user_id, cart_hash, expires_at, warnings) VALUES ($1, $2, $3, $4, $5)", [id, userId, cartHash(s), new Date(Date.now() + ttl * 1000), JSON.stringify(warnings)]);
    return { confirmation_id: id, expires_in_seconds: ttl, warnings, ...cart };
  });
}

// askFirst is for assistants: the first try on a cart with warnings is refused even if they are already
// acknowledged, so the second ask cannot be skipped. A person pressing a button does not need it.
export async function placeOrder(userId: string, confirmationId: string, acknowledged: string[] = [], askFirst = false) {
  const outcome = await db.tx(async (q) => {
    const s = await load_state(userId, q, true);
    const c = UUID.test(confirmationId) ? (await q("SELECT * FROM confirmations WHERE id = $1 AND user_id = $2", [confirmationId, userId]))[0] : undefined;
    if (!c || c.used) throw new Rejected("INVALID_CONFIRMATION: call preview_order first");
    if (Date.now() > new Date(c.expires_at).getTime()) throw new Rejected("CONFIRMATION_EXPIRED: preview again");
    assertCartSafe(s);
    if (c.cart_hash !== cartHash(s)) throw new Rejected("CART_CHANGED: preview again");
    const warnings = c.warnings as string[];
    const firstTry = askFirst && warnings.length > 0 &&
      !(await q("SELECT 1 FROM confirmations WHERE user_id = $1 AND cart_hash = $2 AND asked AND NOT used AND expires_at > now()", [userId, c.cart_hash])).length;
    if (firstTry || warnings.some((w) => !acknowledged.includes(w))) {
      await q("UPDATE confirmations SET asked = true WHERE id = $1", [confirmationId]);
      return { ask: warnings }; // returned, not thrown, so the mark is kept
    }
    const cart = cartView(s);
    const id = randomUUID();
    await q("UPDATE confirmations SET used = true WHERE user_id = $1", [userId]); // the cart is gone, so every preview is
    await q("INSERT INTO orders (id, user_id, items, total) VALUES ($1, $2, $3, $4)", [id, userId, JSON.stringify(cart.items), cart.total]);
    await q("UPDATE users SET cart = '{}', extra = '[]' WHERE id = $1", [userId]);
    return { id };
  });
  if ("ask" in outcome) throw new Rejected(`ASK_USER_AGAIN: ${outcome.ask!.join(", ")}. Only after the user agrees, resend with acknowledge_warnings.`);
  return trackOrder(userId, outcome.id);
}

// Status is derived from timestamps, so no background timer is needed on a scale-to-zero host.
const STAGES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
function statusOf(o: { placed_at: string | Date; cancelled: boolean }) {
  const step = Number(process.env.SIM_STEP_SECONDS ?? 30);
  const elapsed = Math.max(0, Date.now() - new Date(o.placed_at).getTime()) / 1000;
  return o.cancelled ? "CANCELLED" : STAGES[Math.min(4, Math.floor(elapsed / step))];
}
export async function trackOrder(userId: string, orderId: string) {
  const [o] = UUID.test(orderId) ? await db.query("SELECT total, placed_at, cancelled FROM orders WHERE id = $1 AND user_id = $2", [orderId, userId]) : [];
  if (!o) throw new Rejected("UNKNOWN_ORDER");
  return { order_id: orderId, status: statusOf(o), total: Number(o.total) };
}
export async function listOrders(userId: string) {
  const rows = await db.query("SELECT id, items, total, placed_at, cancelled FROM orders WHERE user_id = $1 ORDER BY placed_at DESC LIMIT 20", [userId]);
  return rows.map((o) => ({ order_id: o.id as string, status: statusOf(o), total: Number(o.total), placed_at: new Date(o.placed_at).toISOString(), items: o.items }));
}
export async function cancelOrder(userId: string, orderId: string) {
  if (!["PLACED", "ACCEPTED"].includes((await trackOrder(userId, orderId)).status)) throw new Rejected("TOO_LATE_TO_CANCEL");
  await db.query("UPDATE orders SET cancelled = true WHERE id = $1 AND user_id = $2", [orderId, userId]);
  return trackOrder(userId, orderId);
}
