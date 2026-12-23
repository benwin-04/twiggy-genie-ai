// Runs the model exported by ml/train_intent.py. No Python needed in production.
import { readFileSync } from "node:fs";
const m = JSON.parse(readFileSync(new URL("../data/intent_model.json", import.meta.url), "utf8"));

export function classify(text: string): { label: string; confidence: number } {
  const tf = new Map<number, number>();
  for (const word of text.toLowerCase().split(/\s+/).filter(Boolean)) {
    const w = ` ${word} `;
    for (let n = 2; n <= 4; n++) {
      let o = 0;
      const add = () => { const g = w.slice(o, o + n); if (Object.hasOwn(m.vocab, g)) tf.set(m.vocab[g], (tf.get(m.vocab[g]) ?? 0) + 1); };
      add();
      while (o + n < w.length) { o++; add(); }
      if (o === 0) break;
    }
  }
  const x = [...tf].map(([i, c]) => [i, (1 + Math.log(c)) * m.idf[i]]);
  const norm = Math.hypot(...x.map(([, v]) => v)) || 1;
  const scores: number[] = m.coef.map((row: number[], k: number) => m.intercept[k] + x.reduce((s, [i, v]) => s + (row[i] * v) / norm, 0));
  const exp = scores.map((s) => Math.exp(s - Math.max(...scores)));
  const best = scores.indexOf(Math.max(...scores));
  return { label: m.classes[best], confidence: exp[best] / exp.reduce((a, b) => a + b, 0) };
}
