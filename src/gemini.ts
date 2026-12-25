// One streaming call to the Gemini API (REST), with a short retry on rate limits.
export type Part = { text?: string; thought?: boolean; thoughtSignature?: string; functionCall?: { id?: string; name: string; args?: Record<string, unknown> }; functionResponse?: { id?: string; name: string; response: unknown } };
export type Content = { role: "user" | "model"; parts: Part[] };
export type Usage = { input: number; output: number };
export type Timing = { ms: number; waitMs: number };
export class GeminiError extends Error {
  constructor(message: string, public code?: "RATE_LIMIT" | "DAILY_LIMIT") { super(message); }
}
export const modelName = () => process.env.GEMINI_MODEL ?? "gemini-3.5-flash-lite";
const log = (line: string) => { if (process.env.NODE_ENV !== "test") console.log(line); };

export async function generate(body: object, onText: (delta: string) => void): Promise<{ parts: Part[]; usage: Usage; timing: Timing }> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new GeminiError("GEMINI_API_KEY is not set on the server.");
  const base = process.env.GEMINI_BASE_URL ?? "https://generativelanguage.googleapis.com";
  const model = modelName();
  let waitMs = 0;
  for (let attempt = 0; ; attempt++) {
    const started = Date.now();
    const res = await fetch(`${base}/v1beta/models/${model}:streamGenerateContent?alt=sse`, {
      method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key }, body: JSON.stringify(body), signal: AbortSignal.timeout(90_000),
    });
    if (!res.ok) {
      const detail = await res.text();
      console.error("Gemini error", res.status, detail);
      // Google names the limit that was hit and often says how long to wait.
      const daily = res.status === 429 && /PerDay/i.test(detail);
      const asked = 1000 * Number(detail.match(/"retryDelay"\s*:\s*"([\d.]+)s"/)?.[1] ?? 0);
      if ((res.status === 429 || res.status >= 500) && !daily && asked <= 40_000 && attempt < 2) {
        await new Promise((done) => setTimeout(done, asked || Number(process.env.GEMINI_RETRY_MS ?? 4000) * (attempt + 1)));
        waitMs += Date.now() - started;
        continue;
      }
      if (daily) throw new GeminiError(`Today's free limit for ${model} is used up. It resets at midnight Pacific time.`, "DAILY_LIMIT");
      if (res.status === 429) throw new GeminiError("The Gemini usage limit was reached. Wait a minute and try again.", "RATE_LIMIT");
      let message = "";
      try { message = [JSON.parse(detail)].flat()[0].error.message; } catch {}
      throw new GeminiError(`Gemini returned ${res.status}. ${message}`);
    }
    const parts: Part[] = [];
    const usage = { input: 0, output: 0 };
    const read = (line: string) => {
      if (!line.startsWith("data:")) return;
      const chunk = JSON.parse(line.slice(5));
      // Keep every part as received: thought signatures must be sent back unchanged.
      for (const part of (chunk.candidates?.[0]?.content?.parts ?? []) as Part[]) {
        if (part.text === "" && !part.thoughtSignature) continue;
        parts.push(part);
        if (part.text && !part.thought) onText(part.text);
      }
      if (chunk.usageMetadata) {
        usage.input = chunk.usageMetadata.promptTokenCount ?? 0;
        usage.output = (chunk.usageMetadata.candidatesTokenCount ?? 0) + (chunk.usageMetadata.thoughtsTokenCount ?? 0);
      }
    };
    let buffer = "";
    const decoder = new TextDecoder();
    for await (const bytes of res.body!) {
      buffer += decoder.decode(bytes, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop()!;
      lines.forEach(read);
    }
    read(buffer);
    const ms = Date.now() - started;
    log(`Gemini ${model}: ${ms} ms, waited ${waitMs} ms, ${usage.input} tokens in, ${usage.output} out`);
    return { parts, usage, timing: { ms, waitMs } };
  }
}
