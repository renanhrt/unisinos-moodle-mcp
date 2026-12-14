import { Bm25, rank, rrf } from "./bm25.js";
import { dot, type Embedder } from "./embedder.js";
import { searchableText } from "./indexer.js";
import { decodeVec, listIndexes, loadCourseIndex, type Chunk, type CourseIndex } from "./store.js";

export type SearchMode = "hybrid" | "keyword" | "semantic";

export interface SearchOptions {
  mode?: SearchMode;
  limit?: number;
  courseids?: number[];
  /** incluir a etiqueta (disciplina, semana, arquivo, página) no texto buscado */
  withHeader?: boolean;
}

export interface Hit {
  chunk: Chunk;
  /** posição em cada lista (1 = primeiro), para explicar por que apareceu */
  keywordRank?: number;
  semanticRank?: number;
}

const CANDIDATES = 50;

/**
 * Busca nos trechos: por palavra-chave (BM25), por sentido (vetores) ou as duas,
 * combinadas por Reciprocal Rank Fusion. Sem vetores, cai para palavra-chave.
 */
export async function searchChunks(chunks: Chunk[], query: string, embedder: Embedder | null, opts: SearchOptions = {}): Promise<Hit[]> {
  const mode = opts.mode ?? "hybrid";
  const limit = opts.limit ?? 5;
  const pool = opts.courseids?.length ? chunks.filter((c) => opts.courseids!.includes(c.courseid)) : chunks;
  if (!pool.length) return [];

  const lists: number[][] = [];
  let keyword: number[] = [];
  let semantic: number[] = [];

  if (mode !== "semantic") {
    const bm25 = new Bm25(pool.map((c) => searchableText(c, opts.withHeader ?? true)));
    keyword = rank(bm25.scores(query), CANDIDATES);
    lists.push(keyword);
  }
  const withVecs = pool.some((c) => c.vec);
  if (mode !== "keyword" && embedder && withVecs) {
    const q = await embedder.embedQuery(query);
    const sims = pool.map((c) => (c.vec ? dot(q, decodeVec(c.vec)) : -1));
    semantic = rank(sims.map((s) => s + 1), CANDIDATES); // +1: rank descarta pontuação ≤ 0
    lists.push(semantic);
  }
  if (!lists.length) return [];

  const order = lists.length === 1 ? lists[0]! : rrf(lists);
  const pos = (list: number[], i: number) => {
    const p = list.indexOf(i);
    return p >= 0 ? p + 1 : undefined;
  };
  return order.slice(0, limit).map((i) => ({ chunk: pool[i]!, keywordRank: pos(keyword, i), semanticRank: pos(semantic, i) }));
}

/** Cache em memória dos índices salvos (recarrega o que mudou no disco). */
const cache = new Map<number, { mtimeMs: number; idx: CourseIndex }>();

export async function loadAllChunks(): Promise<{ chunks: Chunk[]; indexes: CourseIndex[] }> {
  const indexes: CourseIndex[] = [];
  for (const { courseid, mtimeMs } of await listIndexes()) {
    const hit = cache.get(courseid);
    if (hit && hit.mtimeMs === mtimeMs) {
      indexes.push(hit.idx);
      continue;
    }
    const idx = await loadCourseIndex(courseid);
    if (!idx) continue;
    cache.set(courseid, { mtimeMs, idx });
    indexes.push(idx);
  }
  return { chunks: indexes.flatMap((i) => i.chunks), indexes };
}

export function clearSearchCache(): void {
  cache.clear();
}
