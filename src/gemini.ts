// One streaming call to the Gemini API (REST), with a short retry on rate limits.
export type Part = { text?: string; thought?: boolean; thoughtSignature?: string; functionCall?: { id?: string; name: string; args?: Record<string, unknown> }; functionResponse?: { id?: string; name: string; response: unknown } };
export type Content = { role: "user" | "model"; parts: Part[] };
export type Usage = { input: number; output: number };
export class GeminiError extends Error {}

export async function generate(body: object, onText: (delta: string) => void): Promise<{ parts: Part[]; usage: Usage }> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new GeminiError("GEMINI_API_KEY is not set on the server.");
  const base = process.env.GEMINI_BASE_URL ?? "https://generativelanguage.googleapis.com";
  const model = process.env.GEMINI_MODEL ?? "gemini-helium";
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${base}/v1beta/models/${model}:streamGenerateContent?alt=sse`, {
      method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key }, body: JSON.stringify(body), signal: AbortSignal.timeout(90_000),
    });
    if ((res.status === 429 || res.status >= 500) && attempt < 2) {
      await new Promise((done) => setTimeout(done, Number(process.env.GEMINI_RETRY_MS ?? 4000) * (attempt + 1)));
      continue;
    }
    if (!res.ok) {
      const detail = await res.text();
      console.error("Gemini error", res.status, detail);
      if (res.status === 429) throw new GeminiError("The Gemini usage limit was reached. Wait a minute and try again.");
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
    return { parts, usage };
  }
}
