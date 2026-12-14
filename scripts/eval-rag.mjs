// Avalia a busca no material: para cada pergunta com a resposta conhecida (arquivo e página),
// mede se o trecho certo aparece entre os primeiros resultados em cada configuração.
//
// Uso: npm run build && node scripts/eval-rag.mjs [perguntas.json]
// Padrão: ~/.unisinos-moodle-mcp/eval/questions.json  (fora do repositório: cita o seu material)
//
// Formato das perguntas:
// [{ "q": "o que é H0?", "expect": [{ "file": "Testes de Hipóteses.pdf", "where": "Página 12" }] }]
// "where" é opcional (sem ele, qualquer trecho do arquivo conta).
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DATA_DIR } from "../dist/config.js";
import { LocalEmbedder } from "../dist/rag/embedder.js";
import { loadAllChunks, searchChunks } from "../dist/rag/search.js";

const file = process.argv[2] ?? join(DATA_DIR, "eval", "questions.json");
const questions = JSON.parse(await readFile(file, "utf8"));
const { chunks } = await loadAllChunks();
if (!chunks.length) throw new Error("Índice vazio: rode moodle_index_materials antes.");
const embedder = chunks.some((c) => c.vec) ? await LocalEmbedder.create(undefined, 1) : null;

const CONFIGS = [
  { name: "palavras-chave (só o texto)", mode: "keyword", withHeader: false },
  { name: "palavras-chave + etiqueta", mode: "keyword", withHeader: true },
  { name: "sentido (vetores)", mode: "semantic", withHeader: true },
  { name: "híbrida (palavras + sentido)", mode: "hybrid", withHeader: true },
];
const K = 10;
const isHit = (c, q) => q.expect.some((e) => c.file === e.file && (!e.where || c.where === e.where));
// critério tolerante: mesmo arquivo e página/slide vizinho (o conteúdo costuma ocupar duas páginas seguidas)
const num = (w) => Number(/(\d+)$/.exec(w ?? "")?.[1] ?? NaN);
const isNear = (c, q) => q.expect.some((e) => c.file === e.file && (!e.where || c.where === e.where || Math.abs(num(c.where) - num(e.where)) <= 1));

const results = [];
for (const cfg of CONFIGS) {
  let hit1 = 0, hit5 = 0, rr = 0, near5 = 0;
  const misses = [];
  for (const q of questions) {
    const hits = await searchChunks(chunks, q.q, embedder, { mode: cfg.mode, withHeader: cfg.withHeader, limit: K });
    const pos = hits.findIndex((h) => isHit(h.chunk, q));
    const posNear = hits.findIndex((h) => isNear(h.chunk, q));
    if (posNear >= 0 && posNear < 5) near5++;
    if (pos === 0) hit1++;
    if (pos >= 0 && pos < 5) hit5++;
    if (pos >= 0) rr += 1 / (pos + 1);
    if (pos < 0 || pos >= 5) misses.push({ q: q.q, expected: q.expect, got: hits.slice(0, 3).map((h) => `${h.chunk.file} — ${h.chunk.where}`), position: pos >= 0 ? pos + 1 : null });
  }
  const n = questions.length;
  results.push({ ...cfg, n, hitAt1: hit1 / n, hitAt5: hit5 / n, nearAt5: near5 / n, mrr: rr / n, misses });
}
await embedder?.close();

const pct = (x) => `${(x * 100).toFixed(0)}%`.padStart(5);
console.log(`\n${questions.length} perguntas · ${chunks.length} trechos indexados\n`);
console.log("configuração                       acerto@1  acerto@5  acerto@5 (±1 pág.)  MRR@10");
for (const r of results) console.log(`${r.name.padEnd(34)} ${pct(r.hitAt1)}     ${pct(r.hitAt5)}         ${pct(r.nearAt5)}         ${r.mrr.toFixed(2)}`);
const best = results.at(-1);
if (best.misses.length) {
  console.log(`\nOnde a híbrida não pôs a resposta no top 5 (${best.misses.length}):`);
  for (const m of best.misses) console.log(`  • ${m.q}\n      esperado: ${m.expected.map((e) => `${e.file} — ${e.where ?? "qualquer página"}`).join(" | ")}\n      veio: ${m.got.join(" | ")}${m.position ? ` (certo em ${m.position}º)` : ""}`);
}
const outDir = join(DATA_DIR, "eval");
await mkdir(outDir, { recursive: true });
const out = join(outDir, `results-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.json`);
await writeFile(out, JSON.stringify({ when: new Date().toISOString(), questions: questions.length, chunks: chunks.length, results }, null, 2));
console.log(`\nResultados salvos em ${out}`);
