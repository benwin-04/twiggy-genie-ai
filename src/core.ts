// All safety rules live here. REST routes, MCP tools and the Genie agent must call these functions.
import { readFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

export type Diet = "veg" | "jain" | "eggetarian" | "nonveg";
export type Profile = { diet: Diet; allergens: string[]; city: string; budget: number; lat: number; lng: number };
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

// ---- per-user state. In-memory to keep the starter short: move to Postgres before deploying. ----
type Confirmation = { userId: string; hash: string; expires: number; used: boolean; warnings: string[] };
type Order = { userId: string; total: number; placedAt: number; cancelled: boolean };
type State = { profile: Profile; cart: Map<string, number>; extra: string[] };
export const users = new Map<string, State>();
const confirmations = new Map<string, Confirmation>();
const orders = new Map<string, Order>();

export function createUser(input: { diet: Diet; allergens?: string[]; city: string; budget?: number }) {
  const userId = randomUUID();
  const profile = { diet: input.diet, allergens: normaliseAllergens(input.allergens), city: input.city, budget: input.budget ?? 500, ...cityCentre(input.city) };
  users.set(userId, { profile, cart: new Map(), extra: [] });
  return userId;
}
const state = (userId: string) => { const s = users.get(userId); if (!s) throw new Rejected("UNKNOWN_USER"); return s; };
// Allergies mentioned mid-conversation can only make the rules stricter.
const restrict = (s: State, more?: string[]) => { s.extra = [...new Set([...s.extra, ...normaliseAllergens(more)])]; };

export type SearchFilters = { query?: string; cuisine?: string; veg_only?: boolean; max_price?: number; min_rating?: number; max_eta_minutes?: number; min_spice?: number; max_spice?: number; exclude_allergens?: string[]; limit?: number };
export function search(userId: string, f: SearchFilters) {
  const s = state(userId);
  restrict(s, f.exclude_allergens);
  const words = (f.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const hits = new Map<string, Dish[]>();
  for (const d of dishes.values()) {
    const r = restaurants.get(d.restaurant_id)!;
    if (blockedReasons(d, s.profile, s.extra).length) continue;
    if (f.cuisine && r.cuisine.toLowerCase() !== f.cuisine.toLowerCase()) continue;
    if (f.veg_only && d.veg_type !== "veg") continue;
    if (words.some((w) => !d.name.toLowerCase().includes(w))) continue;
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

export function menu(userId: string, restaurantId: string) {
  const s = state(userId);
  if (!restaurants.has(restaurantId)) throw new Rejected("UNKNOWN_RESTAURANT");
  return [...dishes.values()].filter((d) => d.restaurant_id === restaurantId).map((d) => ({ dish_id: d.id, name: d.name, price: d.price, veg_type: d.veg_type, spice_level: d.spice_level, allergens: d.allergens, eta_minutes: etaMinutes(d, s.profile), blocked_reasons: blockedReasons(d, s.profile, s.extra) }));
}

export function viewCart(userId: string) {
  const s = state(userId);
  const items = [...s.cart].map(([id, quantity]) => { const d = dishes.get(id)!; return { dish_id: id, name: d.name, restaurant_id: d.restaurant_id, unit_price: d.price, quantity, line_total: d.price * quantity }; });
  return { items, total: items.reduce((a, i) => a + i.line_total, 0), eta_minutes: Math.max(0, ...[...s.cart.keys()].map((id) => etaMinutes(dishes.get(id)!, s.profile))) };
}

// The tool list in the brief has no "remove" tool, so this one also edits: mode "set" with 0 removes.
export function addToCart(userId: string, dishId: string, quantity = 1, mode: "add" | "set" = "add", exclude?: string[]) {
  const s = state(userId);
  restrict(s, exclude);
  const d = dishes.get(dishId);
  if (!d) throw new Rejected("UNKNOWN_DISH");
  const next = mode === "set" ? quantity : (s.cart.get(dishId) ?? 0) + quantity;
  if (next <= 0) { s.cart.delete(dishId); return viewCart(userId); }
  const why = blockedReasons(d, s.profile, s.extra);
  if (why.length) throw new Rejected(`BLOCKED ${dishId}: ${why.join(", ")}`);
  if (next > 50) throw new Rejected("QUANTITY_TOO_LARGE");
  s.cart.set(dishId, next);
  return viewCart(userId);
}

const cartHash = (userId: string) => createHash("sha256").update(JSON.stringify(viewCart(userId).items.sort((a, b) => a.dish_id.localeCompare(b.dish_id)))).digest("hex");
function assertCartSafe(userId: string) {
  const s = state(userId);
  if (!s.cart.size) throw new Rejected("CART_EMPTY");
  for (const id of s.cart.keys()) { const why = blockedReasons(dishes.get(id)!, s.profile, s.extra); if (why.length) throw new Rejected(`BLOCKED ${id}: ${why.join(", ")}`); }
}

export function preview(userId: string) {
  assertCartSafe(userId);
  const cart = viewCart(userId);
  const warnings: string[] = [];
  if (cart.total > 2000) warnings.push("OVER_2000");
  if (cart.total > state(userId).profile.budget) warnings.push("OVER_BUDGET");
  const id = randomUUID();
  const ttl = Number(process.env.CONFIRM_TTL_SECONDS ?? 300);
  confirmations.set(id, { userId, hash: cartHash(userId), expires: Date.now() + ttl * 1000, used: false, warnings });
  return { confirmation_id: id, expires_in_seconds: ttl, warnings, ...cart };
}

export function placeOrder(userId: string, confirmationId: string, acknowledged: string[] = []) {
  const c = confirmations.get(confirmationId);
  if (!c || c.userId !== userId || c.used) throw new Rejected("INVALID_CONFIRMATION: call preview_order first");
  if (Date.now() > c.expires) throw new Rejected("CONFIRMATION_EXPIRED: preview again");
  assertCartSafe(userId);
  if (c.hash !== cartHash(userId)) throw new Rejected("CART_CHANGED: preview again");
  const missing = c.warnings.filter((w) => !acknowledged.includes(w));
  if (missing.length) throw new Rejected(`ASK_USER_AGAIN: ${missing.join(", ")}. Only after the user agrees, resend with acknowledge_warnings.`);
  c.used = true;
  const id = randomUUID();
  orders.set(id, { userId, total: viewCart(userId).total, placedAt: Date.now(), cancelled: false });
  const s = state(userId); s.cart.clear(); s.extra = [];
  return trackOrder(userId, id);
}

// Status is derived from timestamps, so no background timer is needed on a scale-to-zero host.
const STAGES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
const own = (userId: string, orderId: string) => { const o = orders.get(orderId); if (!o || o.userId !== userId) throw new Rejected("UNKNOWN_ORDER"); return o; };
export function trackOrder(userId: string, orderId: string) {
  const o = own(userId, orderId);
  const step = Number(process.env.SIM_STEP_SECONDS ?? 30);
  const status = o.cancelled ? "CANCELLED" : STAGES[Math.min(4, Math.floor((Date.now() - o.placedAt) / 1000 / step))];
  return { order_id: orderId, status, total: o.total };
}
export function cancelOrder(userId: string, orderId: string) {
  if (!["PLACED", "ACCEPTED"].includes(trackOrder(userId, orderId).status)) throw new Rejected("TOO_LATE_TO_CANCEL");
  own(userId, orderId).cancelled = true;
  return trackOrder(userId, orderId);
}
