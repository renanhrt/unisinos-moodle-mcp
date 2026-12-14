import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DATA_DIR } from "../config.js";

/** Um trecho indexado: uma página/slide/aba (ou parte dela) com a "etiqueta" de onde veio. */
export interface Chunk {
  /** chave do arquivo/descrição de origem (para reindexar só o que mudou) */
  source: string;
  courseid: number;
  course: string;
  section: string;
  activity: string;
  type: string;
  /** nome do arquivo, ou "Descrição da atividade" */
  file: string;
  /** "Página 3", "Slide 7", "Planilha \"Média\"", "Descrição"… */
  where: string;
  url?: string;
  text: string;
  /** vetor em base64 (Float32Array); ausente se o modelo não estava disponível */
  vec?: string;
}

export interface CourseIndex {
  version: 1;
  model: string | null;
  courseid: number;
  course: string;
  updatedAt: string;
  /** fonte → carimbo (data:tamanho ou hash) e motivo, se foi pulada */
  sources: Record<string, { stamp: string; skipped?: string }>;
  chunks: Chunk[];
}

export function indexDir(): string {
  return join(DATA_DIR, "index");
}

export function encodeVec(v: Float32Array): string {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("base64");
}

export function decodeVec(s: string): Float32Array {
  const buf = Buffer.from(s, "base64");
  return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
}

export async function loadCourseIndex(courseid: number): Promise<CourseIndex | null> {
  try {
    return JSON.parse(await readFile(join(indexDir(), `${courseid}.json`), "utf8")) as CourseIndex;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export async function saveCourseIndex(idx: CourseIndex): Promise<void> {
  await mkdir(indexDir(), { recursive: true });
  await writeFile(join(indexDir(), `${idx.courseid}.json`), JSON.stringify(idx));
}

/** Todos os índices salvos, com a data de modificação do arquivo (para cache em memória). */
export async function listIndexes(): Promise<{ courseid: number; mtimeMs: number }[]> {
  const names = await readdir(indexDir()).catch(() => [] as string[]);
  const out = [];
  for (const n of names) {
    const m = /^(\d+)\.json$/.exec(n);
    if (!m) continue;
    const st = await stat(join(indexDir(), n));
    out.push({ courseid: Number(m[1]), mtimeMs: st.mtimeMs });
  }
  return out;
}

export async function deleteIndexes(): Promise<void> {
  await rm(indexDir(), { recursive: true, force: true });
}
