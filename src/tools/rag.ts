import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { formatDate } from "../moodle/format.js";
import { getSession } from "../moodle/session.js";
import { LocalEmbedder, type Embedder } from "../rag/embedder.js";
import { indexCourses, type IndexProgress, type IndexReport } from "../rag/indexer.js";
import { clearSearchCache, loadAllChunks, searchChunks } from "../rag/search.js";
import { classifyCourse, getEnrolledCourses } from "./courses.js";
import { describeError, READ_ONLY } from "./helpers.js";

/** Para testes: troca o modelo de verdade por um falso. */
type Factory = (purpose: "index" | "search", log: (m: string) => void) => Promise<Embedder | null>;
let factory: Factory = async (purpose, log) => LocalEmbedder.create(log, purpose === "search" ? 1 : undefined);
let waitMs = 20_000;
export function setEmbedderFactoryForTests(f: Factory, wait = 20_000): void {
  factory = f;
  waitMs = wait;
  job = null;
  void searchEmbedder?.then((e) => e?.close());
  searchEmbedder = null;
}

interface Job {
  startedAt: number;
  progress: IndexProgress;
  done: boolean;
  report?: IndexReport;
  warning?: string;
  error?: string;
  promise: Promise<void>;
}
let job: Job | null = null;
let searchEmbedder: Promise<Embedder | null> | null = null;

function getSearchEmbedder(): Promise<Embedder | null> {
  searchEmbedder ??= factory("search", () => {}).catch(() => null);
  return searchEmbedder;
}

const text = (t: string, isError = false): CallToolResult => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });

function describeProgress(p: IndexProgress, startedAt: number): string {
  const min = Math.floor((Date.now() - startedAt) / 60_000);
  const parts = [`⏳ Indexando o material (${min} min até agora).`];
  if (p.message) parts.push(p.message + ".");
  if (p.phase === "lendo") parts.push(`Lendo arquivos: ${p.filesDone} de ${p.filesTotal}${p.course ? ` · ${p.course}` : ""}${p.current ? ` · ${p.current}` : ""}.`);
  if (p.phase === "vetores") parts.push(`Gerando vetores: ${p.chunksDone} de ${p.chunksTotal} trechos.`);
  parts.push("Dá para continuar usando as outras ferramentas. Chame moodle_index_materials de novo para ver o andamento.");
  return parts.join(" ");
}

function describeReport(j: Job): string {
  const r = j.report!;
  const lines = [
    `✅ Material indexado em ${r.seconds < 90 ? `${r.seconds} s` : `${Math.round(r.seconds / 60)} min`}${r.withVectors ? "" : " (só palavra-chave)"}.`,
    ...r.courses.map((c) => `  • ${c.course}: ${c.chunks} trechos de ${c.files} arquivos/descrições${c.reused ? ` (${c.reused} sem mudança, reaproveitados)` : ""}`),
    `Trechos novos nesta rodada: ${r.newChunks}.`,
  ];
  if (r.skipped.length) {
    lines.push(`Ficaram de fora (${r.skipped.length}):`, ...r.skipped.slice(0, 15).map((s) => `  – ${s.file} (${s.course}): ${s.reason}`));
    if (r.skipped.length > 15) lines.push(`  … e mais ${r.skipped.length - 15}.`);
  }
  if (j.warning) lines.push(`Atenção: ${j.warning}`);
  lines.push("Agora use moodle_search_materials para buscar no material.");
  return lines.join("\n");
}

export function registerRagTools(server: McpServer): void {
  server.registerTool(
    "moodle_index_materials",
    {
      title: "Indexar o material das disciplinas",
      description:
        "Lê os materiais das disciplinas (PDF, slides, Word, planilhas, páginas e descrições das atividades) e monta um índice de busca " +
        "neste computador, para moodle_search_materials. Na primeira vez baixa um modelo de busca (~135 MB) e pode levar alguns minutos; " +
        "depois só lê o que mudou. Roda em segundo plano: chame de novo para ver o andamento. Nada é alterado no Moodle.",
      inputSchema: {
        courseids: z.array(z.number().int().positive()).optional().describe("só estas disciplinas (padrão: as do semestre atual)"),
        rebuild: z.boolean().default(false).describe("refazer tudo do zero em vez de só o que mudou"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ courseids, rebuild }): Promise<CallToolResult> => {
      try {
        if (job && !job.done) {
          await Promise.race([job.promise, new Promise((r) => setTimeout(r, waitMs))]);
          if (!job.done) return text(describeProgress(job.progress, job.startedAt));
        }
        if (job?.done) {
          const finished = job;
          job = null;
          if (finished.error) return text(`❌ A indexação parou: ${finished.error}`, true);
          return text(describeReport(finished));
        }

        const { client, site } = await getSession();
        const all = await getEnrolledCourses(client, site.userid);
        const courses = courseids ? all.filter((c) => courseids.includes(c.id)) : all.filter((c) => classifyCourse(c) === "inprogress");
        if (!courses.length) return text("Nenhuma disciplina para indexar.", true);

        const j: Job = {
          startedAt: Date.now(),
          progress: { phase: "preparando", filesDone: 0, filesTotal: 0, chunksDone: 0, chunksTotal: 0 },
          done: false,
          promise: Promise.resolve(),
        };
        j.promise = (async () => {
          let embedder: Embedder | null = null;
          try {
            embedder = await factory("index", (m) => (j.progress = { ...j.progress, message: m }));
          } catch (err) {
            j.warning = `o modelo de busca por sentido não carregou (${err instanceof Error ? err.message : String(err)}); o índice funciona só por palavra-chave.`;
          }
          try {
            j.report = await indexCourses(client, courses, embedder, (p) => (j.progress = p), { rebuild });
            clearSearchCache();
          } finally {
            await embedder?.close();
          }
        })()
          .catch((err) => {
            j.error = describeError(err);
          })
          .finally(() => {
            j.done = true;
          });
        job = j;

        await Promise.race([j.promise, new Promise((r) => setTimeout(r, waitMs))]);
        if (!j.done) return text(describeProgress(j.progress, j.startedAt));
        job = null;
        if (j.error) return text(`❌ A indexação parou: ${j.error}`, true);
        return text(describeReport(j));
      } catch (err) {
        return text(describeError(err), true);
      }
    },
  );

  server.registerTool(
    "moodle_search_materials",
    {
      title: "Buscar no material das disciplinas",
      description:
        "Busca nos materiais já indexados (moodle_index_materials) e devolve os trechos mais relevantes com a origem: disciplina, semana, " +
        "arquivo, página/slide e link. Responda ao aluno citando essas origens. Combina busca por sentido e por palavras exatas. " +
        "Não use para responder questionários que valem nota.",
      inputSchema: {
        query: z.string().min(2).max(500).describe("a pergunta ou o assunto, em linguagem natural"),
        courseids: z.array(z.number().int().positive()).optional().describe("limitar a estas disciplinas"),
        limit: z.number().int().min(1).max(15).default(5),
        mode: z.enum(["hybrid", "keyword", "semantic"]).default("hybrid").describe("padrão: hybrid (sentido + palavras)"),
      },
      annotations: READ_ONLY,
    },
    async ({ query, courseids, limit, mode }): Promise<CallToolResult> => {
      try {
        const { chunks, indexes } = await loadAllChunks();
        if (!chunks.length) {
          return text("O material ainda não foi indexado. Use moodle_index_materials primeiro (a primeira vez leva alguns minutos).", true);
        }
        const needsVectors = mode !== "keyword" && chunks.some((c) => c.vec);
        const embedder = needsVectors ? await getSearchEmbedder() : null;
        const hits = await searchChunks(chunks, query, embedder, { mode, limit, courseids });
        const oldest = indexes.map((i) => i.updatedAt).sort()[0];
        const ageDays = oldest ? (Date.now() - Date.parse(oldest)) / 86_400_000 : 0;
        const notes: string[] = [];
        if (needsVectors && !embedder) notes.push("modelo de busca por sentido indisponível; resultados só por palavra-chave");
        if (ageDays > 7) notes.push(`índice atualizado em ${formatDate(Date.parse(oldest!) / 1000)}; rode moodle_index_materials para incluir materiais novos`);

        const out = {
          query,
          results: hits.map((h, i) => ({
            n: i + 1,
            course: h.chunk.course,
            section: h.chunk.section,
            activity: h.chunk.activity,
            file: h.chunk.file,
            where: h.chunk.where,
            url: h.chunk.url,
            matchedBy: [h.keywordRank ? "palavras" : null, h.semanticRank ? "sentido" : null].filter(Boolean).join(" + "),
            text: h.chunk.text.length > 1500 ? h.chunk.text.slice(0, 1499) + "…" : h.chunk.text,
          })),
          note: notes.length ? notes.join("; ") : undefined,
          rule: hits.length ? "Cite a origem (arquivo e página/slide) ao usar estes trechos." : "Nada encontrado no material indexado.",
        };
        return text(JSON.stringify(out, null, 2));
      } catch (err) {
        return text(describeError(err), true);
      }
    },
  );
}
