import { createServer } from "node:http";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import * as z from "zod";
import { readFileSync } from "node:fs";
import * as core from "./core.js";
import { buildServer } from "./tools.js";
import { handleChat, handleOrderEvents } from "./genie.js";
import { handleApi } from "./api.js";
import { HttpError, json, newToken, readJson, sha } from "./http.js";

const mcp = toNodeHandler(createMcpHandler((ctx) => buildServer(ctx.authInfo!.clientId)));
const profileInput = z.object({ diet: z.enum(["veg", "jain", "eggetarian", "nonveg"]), allergens: z.array(z.string()).default([]), city: z.string(), budget: z.number().positive().default(500) });

const page = (file: string, type: string) => ({ type, body: readFileSync(new URL(`../public/${file}`, import.meta.url)) });
const pages: Record<string, { type: string; body: Buffer }> = { "/": page("index.html", "text/html"), "/app.js": page("app.js", "text/javascript"), "/style.css": page("style.css", "text/css") };

export const http = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://local");
  const path = url.pathname;
  try {
    if (path === "/api/eval/token" && req.method === "POST") {
      const userId = await core.createUser(profileInput.parse(await readJson(req)));
      const token = newToken("tw_");
      await core.saveToken(sha(token), userId); // only the hash is stored
      return json(res, 200, { token });
    }
    if (path === "/mcp") {
      const token = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
      const userId = token && (await core.userForToken(sha(token)));
      if (!userId) return json(res, 401, { error: "invalid token" }, { "www-authenticate": "Bearer" });
      return mcp(Object.assign(req, { auth: { token, clientId: userId, scopes: [] } }), res);
    }
    if (path === "/health") return json(res, 200, { ok: true, database_url_set: Boolean(process.env.DATABASE_URL) });
    if (req.method === "GET" && Object.hasOwn(pages, path)) {
      const p = pages[path];
      return res.writeHead(200, { "content-type": `${p.type}; charset=utf-8`, "content-security-policy": "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'", "x-content-type-options": "nosniff", "cache-control": "no-cache" }).end(p.body);
    }
    if (path === "/api/chat" || path === "/api/chat/reset") return await handleChat(req, res, path);
    const events = req.method === "GET" && path.match(/^\/api\/orders\/([^/]+)\/events$/);
    if (events) return await handleOrderEvents(req, res, events[1]);
    if (path.startsWith("/api/")) return await handleApi(req, res, url);
    return json(res, 404, { error: "not found" });
  } catch (e) {
    if (e instanceof HttpError) return json(res, e.status, { error: e.message });
    if (e instanceof core.Rejected) return json(res, e.message.startsWith("UNKNOWN_") ? 404 : 400, { error: e.message });
    if (e instanceof z.ZodError) return json(res, 400, { error: e.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
    if (e instanceof SyntaxError) return json(res, 400, { error: "body is not valid JSON" });
    console.error(e); // never send database errors to the caller
    if (res.headersSent) return res.end();
    return json(res, 500, { error: "server error" });
  }
});
if (process.env.NODE_ENV !== "test") http.listen(Number(process.env.PORT ?? 3000), () => console.log("Genie web app on /, MCP on /mcp"));
