import { terms } from "./text.js";

/** BM25 clássico (k1 = 1.2, b = 0.75) sobre os trechos do índice. */
export class Bm25 {
  private readonly docs: Map<string, number>[] = [];
  private readonly lengths: number[] = [];
  private readonly df = new Map<string, number>();
  private avgLen = 0;

  constructor(texts: string[], private readonly k1 = 1.2, private readonly b = 0.75) {
    for (const text of texts) {
      const tf = new Map<string, number>();
      const ts = terms(text);
      for (const t of ts) tf.set(t, (tf.get(t) ?? 0) + 1);
      for (const t of tf.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1);
      this.docs.push(tf);
      this.lengths.push(ts.length);
    }
    this.avgLen = this.lengths.reduce((a, b) => a + b, 0) / Math.max(1, this.lengths.length);
  }

  /** Pontuação de cada documento (mesma ordem dos textos). */
  scores(query: string): number[] {
    const N = this.docs.length;
    const q = [...new Set(terms(query))];
    return this.docs.map((tf, i) => {
      let s = 0;
      for (const t of q) {
        const f = tf.get(t);
        if (!f) continue;
        const n = this.df.get(t)!;
        const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
        s += idf * ((f * (this.k1 + 1)) / (f + this.k1 * (1 - this.b + (this.b * this.lengths[i]!) / this.avgLen)));
      }
      return s;
    });
  }
}

/** Índices ordenados pela pontuação, descartando zeros. */
export function rank(scores: ArrayLike<number>, limit: number): number[] {
  return Array.from(scores, (s, i) => [s, i] as const)
    .filter(([s]) => s > 0)
    .sort((a, b) => b[0] - a[0])
    .slice(0, limit)
    .map(([, i]) => i);
}

/**
 * Reciprocal Rank Fusion: junta listas ordenadas (palavra-chave e vetores) sem
 * precisar comparar escalas de pontuação diferentes. k = 60 é o valor usual.
 */
export function rrf(lists: number[][], k = 60): number[] {
  const score = new Map<number, number>();
  for (const list of lists) list.forEach((doc, pos) => score.set(doc, (score.get(doc) ?? 0) + 1 / (k + pos + 1)));
  return [...score].sort((a, b) => b[1] - a[1]).map(([doc]) => doc);
}
