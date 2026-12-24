// Small HTTP helpers shared by the server and the REST API.
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
export const sha = (t: string) => createHash("sha256").update(t).digest("hex");
export const newToken = (prefix: string) => prefix + randomBytes(24).toString("base64url");

export function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers }).end(JSON.stringify(body));
}
export async function readJson(req: IncomingMessage): Promise<unknown> {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 10_000) throw new HttpError(413, "body too large");
  }
  return JSON.parse(raw || "{}");
}
