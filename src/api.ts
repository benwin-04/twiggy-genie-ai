// REST API: sign-up, login, profile and commerce. It has no ordering rules of its own;
// every commerce route calls the same function in core.ts as the matching MCP tool.
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { promisify } from "node:util";
import * as z from "zod";
import * as core from "./core.js";
import { db } from "./db.js";
import { HttpError, json, newToken, readJson, sha } from "./http.js";

// ---- passwords ----
const scrypt = promisify(scryptCallback) as (password: string, salt: Buffer, length: number) => Promise<Buffer>;
async function hashPassword(password: string) {
  const salt = randomBytes(16);
  return `${salt.toString("hex")}:${(await scrypt(password, salt, 32)).toString("hex")}`;
}
async function passwordMatches(password: string, stored: string) {
  const [salt, hash] = stored.split(":");
  return timingSafeEqual(await scrypt(password, Buffer.from(salt, "hex"), 32), Buffer.from(hash, "hex"));
}
const unknownUserHash = await hashPassword(randomBytes(16).toString("hex")); // same work for unknown emails

const failures = new Map<string, { count: number; until: number }>(); // per instance, resets on restart
function checkLoginLimit(email: string) {
  const f = failures.get(email);
  if (f && f.count >= 10 && Date.now() < f.until) throw new HttpError(429, "TOO_MANY_ATTEMPTS: try again in 15 minutes");
  if (f && Date.now() >= f.until) failures.delete(email);
}

// ---- sessions ----
const WEEK = 7 * 24 * 60 * 60;
const sessionToken = (req: IncomingMessage) => req.headers.cookie?.match(/(?:^|;\s*)sid=([^;]+)/)?.[1];
function setCookie(req: IncomingMessage, res: ServerResponse, value: string, maxAge: number) {
  const secure = String(req.headers["x-forwarded-proto"] ?? "").startsWith("https") ? "; Secure" : "";
  res.setHeader("set-cookie", `sid=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`);
}
async function startSession(req: IncomingMessage, res: ServerResponse, userId: string) {
  const token = newToken("s_");
  await db.query("INSERT INTO sessions (hash, user_id, expires_at) VALUES ($1, $2, $3)", [sha(token), userId, new Date(Date.now() + WEEK * 1000)]);
  setCookie(req, res, token, WEEK);
}
export async function sessionUser(req: IncomingMessage): Promise<string | undefined> {
  const token = sessionToken(req);
  if (!token) return;
  return (await db.query("SELECT user_id FROM sessions WHERE hash = $1 AND expires_at > now()", [sha(token)]))[0]?.user_id;
}

// ---- input shapes ----
const email = z.string().trim().toLowerCase().max(200).regex(/^[^@\s]+@[^@\s]+\.[^@\s]+$/, "not an email address");
const diet = z.enum(["veg", "jain", "eggetarian", "nonveg"]);
const profileFields = {
  diet, allergens: z.array(z.string()), city: z.string(), budget: z.number().positive().max(100_000),
  address: z.string().max(300), lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180),
};
const Signup = z.object({
  email, password: z.string().min(8, "use at least 8 characters").max(200),
  diet, city: profileFields.city, allergens: profileFields.allergens.default([]), budget: profileFields.budget.default(500),
  address: profileFields.address.default(""), lat: profileFields.lat.optional(), lng: profileFields.lng.optional(),
});
const Login = z.object({ email, password: z.string().max(200) });
// No defaults here: a field that is left out must stay as it is, above all the allergens.
const ProfileChange = z.strictObject(profileFields).partial();
const Search = z.object({
  query: z.string(), cuisine: z.string(), veg_only: z.stringbool(), max_price: z.coerce.number(), min_rating: z.coerce.number(),
  max_eta_minutes: z.coerce.number(), min_spice: z.coerce.number(), max_spice: z.coerce.number(), limit: z.coerce.number().int().min(1).max(20),
}).partial();
const CartChange = z.object({ dish_id: z.string(), quantity: z.number().int().min(0).max(50).default(1), mode: z.enum(["add", "set"]).default("add") });
const Order = z.object({ confirmation_id: z.string(), acknowledge_warnings: z.array(z.string()).default([]) });

export async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL) {
  const method = req.method ?? "GET";
  const route = `${method} ${url.pathname}`;
  const ok = (body: unknown, status = 200) => json(res, status, body);
  // Browsers cannot send this content type across sites without permission, which blocks forged requests.
  if (method !== "GET" && !req.headers["content-type"]?.startsWith("application/json")) throw new HttpError(415, "send content-type: application/json");
  const body = async <T extends z.ZodType>(shape: T) => shape.parse(await readJson(req)) as z.output<T>;

  if (route === "POST /api/signup") {
    const input = await body(Signup);
    const password = await hashPassword(input.password);
    const userId = await db.tx(async (q) => {
      const id = await core.createUser(input, q);
      const made = await q("INSERT INTO accounts (email, password_hash, user_id) VALUES ($1, $2, $3) ON CONFLICT (email) DO NOTHING RETURNING user_id", [input.email, password, id]);
      if (!made.length) throw new HttpError(409, "EMAIL_TAKEN");
      return id;
    });
    await startSession(req, res, userId);
    return ok({ email: input.email, profile: await core.getProfile(userId) }, 201);
  }
  if (route === "POST /api/login") {
    const input = await body(Login);
    checkLoginLimit(input.email);
    const [account] = await db.query("SELECT password_hash, user_id FROM accounts WHERE email = $1", [input.email]);
    const matches = await passwordMatches(input.password, account?.password_hash ?? unknownUserHash);
    if (!account || !matches) {
      const f = failures.get(input.email) ?? { count: 0, until: Date.now() + 15 * 60_000 };
      failures.set(input.email, { count: f.count + 1, until: f.until });
      throw new HttpError(401, "WRONG_EMAIL_OR_PASSWORD");
    }
    failures.delete(input.email);
    await startSession(req, res, account.user_id);
    return ok({ email: input.email, profile: await core.getProfile(account.user_id) });
  }

  // ---- everything below needs a signed-in user ----
  const userId = await sessionUser(req);
  if (!userId) throw new HttpError(401, "SIGN_IN_FIRST");
  const [, , first, second, third] = url.pathname.split("/");

  if (route === "POST /api/logout") {
    await db.query("DELETE FROM sessions WHERE hash = $1", [sha(sessionToken(req)!)]);
    setCookie(req, res, "", 0);
    return ok({ ok: true });
  }
  if (route === "GET /api/me") {
    const [account] = await db.query("SELECT email FROM accounts WHERE user_id = $1", [userId]);
    return ok({ email: account?.email, profile: await core.getProfile(userId) });
  }
  if (route === "PUT /api/me") return ok({ profile: await core.updateProfile(userId, await body(ProfileChange)) });
  if (route === "POST /api/me/token") {
    // A personal token for Cursor or Claude Desktop. Making a new one cancels the old one.
    const token = newToken("tw_");
    await db.tx(async (q) => {
      await q("DELETE FROM tokens WHERE user_id = $1", [userId]);
      await q("INSERT INTO tokens (hash, user_id) VALUES ($1, $2)", [sha(token), userId]);
    });
    return ok({ token, mcp_path: "/mcp" });
  }

  if (route === "GET /api/search") return ok({ restaurants: await core.search(userId, Search.parse(Object.fromEntries(url.searchParams))) });
  if (method === "GET" && first === "restaurants" && third === "menu") return ok({ dishes: await core.menu(userId, second) });
  if (route === "GET /api/cart") return ok(await core.viewCart(userId));
  if (route === "POST /api/cart") {
    const c = await body(CartChange);
    return ok(await core.addToCart(userId, c.dish_id, c.quantity, c.mode));
  }
  if (route === "POST /api/preview") return ok(await core.preview(userId));
  if (route === "POST /api/order") {
    const o = await body(Order);
    return ok(await core.placeOrder(userId, o.confirmation_id, o.acknowledge_warnings), 201);
  }
  if (route === "GET /api/orders") return ok({ orders: await core.listOrders(userId) });
  if (method === "GET" && first === "orders" && second && !third) return ok(await core.trackOrder(userId, second));
  if (method === "POST" && first === "orders" && third === "cancel") return ok(await core.cancelOrder(userId, second));
  throw new HttpError(404, "not found");
}
