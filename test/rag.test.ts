import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client as ClientT } from "@modelcontextprotocol/sdk/client/index.js";

// Pasta de dados isolada antes de carregar os módulos (config.ts lê na importação).
const home = mkdtempSync(join(tmpdir(), "moodle-rag-"));
process.env.UNISINOS_MOODLE_HOME = home;
process.env.MOODLE_TOKEN = "f".repeat(32);

const { terms, chunkText } = await import("../src/rag/text.js");
const { Bm25, rank, rrf } = await import("../src/rag/bm25.js");
const { collectSources, indexCourses } = await import("../src/rag/indexer.js");
const { searchChunks, clearSearchCache } = await import("../src/rag/search.js");
const { loadCourseIndex, deleteIndexes } = await import("../src/rag/store.js");
const { setEmbedderFactoryForTests } = await import("../src/tools/rag.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { createServer } = await import("../src/server.js");
const { resetSession } = await import("../src/moodle/session.js");
import type { Embedder } from "../src/rag/embedder.js";
import type { MoodleClient } from "../src/moodle/client.js";

/** "Modelo" falso: vetor = saco de palavras com hash, normalizado. Sinônimos via um dicionário. */
const SYN: Record<string, string> = { ic: "intervalo", confianca: "intervalo", autovetores: "autovalores" };
function fakeEmbedder(): Embedder & { calls: number } {
  const vec = (t: string) => {
    const v = new Float32Array(64);
    for (const w of terms(t)) {
      const k = SYN[w] ?? w;
      let h = 0;
      for (const ch of k) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
      v[h % 64] += 1;
    }
    const n = Math.hypot(...v) || 1;
    return v.map((x) => x / n);
  };
  const e = {
    name: "fake",
    dims: 64,
    calls: 0,
    async embedPassages(texts: string[], onProgress?: (d: number) => void) {
      e.calls += texts.length;
      onProgress?.(texts.length);
      return texts.map(vec);
    },
    async embedQuery(t: string) {
      return vec(t);
    },
    async close() {},
  };
  return e;
}

// ---------- texto ----------

test("terms: sem acento, minúsculas, sem palavras vazias", () => {
  assert.deepEqual(terms("O Intervalo de Confiança é de 95%: H0 e Hipótese"), ["intervalo", "confianca", "95", "h0", "hipotese"]);
});

test("chunkText: respeita o tamanho, corta em frase e sobrepõe", () => {
  const p = "Frase número um sobre média. ".repeat(60); // ~1.740 caracteres
  const chunks = chunkText(p, 500, 80);
  assert.ok(chunks.length >= 4);
  assert.ok(chunks.every((c) => c.length <= 500));
  assert.ok(chunks.slice(0, -1).every((c) => c.endsWith(".")), "corta no fim de frase");
  assert.ok(chunks[1]!.startsWith("Frase") || chunks[1]!.includes("média"));
  assert.deepEqual(chunkText("curto"), ["curto"]);
  assert.deepEqual(chunkText("   "), []);
});

test("BM25 ordena pelo termo raro e RRF junta listas", () => {
  const bm = new Bm25(["média e variância da amostra", "intervalo de confiança para a média", "cartas de controle da média"]);
  assert.deepEqual(rank(bm.scores("intervalo de confiança"), 5), [1]);
  // 1 aparece bem nas duas listas e ganha de quem só lidera uma delas
  assert.deepEqual(rrf([[0, 1, 2], [1, 2]]).slice(0, 2), [1, 2]);
});

// ---------- coleta e indexação ----------

const PDFTXT = "Leitura sobre estimativa: o intervalo de confiança de 95% indica a faixa provável da média populacional.";
const SECTIONS = () => [
  {
    name: "Semana 1 · Inferência",
    summary: "<p>Nesta semana estudamos estimativa pontual e por intervalo, com exemplos de controle de processos industriais.</p>",
    modules: [
      { id: 10, name: "Leitura | Estimativa", modname: "resource", url: "https://m/mod/resource/view.php?id=10", contents: [{ type: "file", filename: "estimativa.txt", filesize: PDFTXT.length, timemodified: fileTime, fileurl: "https://www.moodle.unisinos.br/webservice/pluginfile.php/1/mod_resource/content/1/estimativa.txt", mimetype: "text/plain" }] },
      { id: 11, name: "Foto do quadro", modname: "resource", contents: [{ type: "file", filename: "quadro.png", filesize: 10, timemodified: 1, fileurl: "https://www.moodle.unisinos.br/webservice/pluginfile.php/1/x/quadro.png", mimetype: "image/png" }] },
      { id: 12, name: "Ficha antiga", modname: "resource", contents: [{ type: "file", filename: "ficha.doc", filesize: 10, timemodified: 1, fileurl: "https://www.moodle.unisinos.br/webservice/pluginfile.php/1/x/ficha.doc", mimetype: "application/msword" }] },
      { id: 13, name: "Oculto", modname: "resource", uservisible: false, contents: [{ type: "file", filename: "oculto.txt", fileurl: "https://www.moodle.unisinos.br/webservice/pluginfile.php/1/x/oculto.txt" }] },
      { id: 14, name: "Aviso", modname: "label", description: "<p>curto</p>" },
    ],
  },
  ...(extraSection ? [extraSection] : []),
];
let fileTime = 100;
let extraSection: unknown = null;
let downloads: string[] = [];

const fakeClient = {
  async call(fn: string) {
    if (fn === "core_course_get_contents") return SECTIONS();
    throw new Error("não simulado: " + fn);
  },
  async downloadFile(url: string) {
    downloads.push(url.split("/").pop()!);
    const body = url.endsWith("estimativa.txt") ? PDFTXT : url.endsWith("autovalores.txt") ? "Autovalores e autovetores de uma matriz quadrada A." : "x";
    return { bytes: new TextEncoder().encode(body), contentType: url.endsWith(".doc") ? "application/msword" : "text/plain" };
  },
} as unknown as MoodleClient;

beforeEach(async () => {
  await deleteIndexes();
  clearSearchCache();
  fileTime = 100;
  extraSection = null;
  downloads = [];
});

test("collectSources: pula oculto e descrições curtas, inclui resumo da seção", () => {
  const s = collectSources(SECTIONS() as never);
  assert.deepEqual(s.map((x) => x.file?.filename ?? x.type), ["section", "estimativa.txt", "quadro.png", "ficha.doc"]);
});

test("indexa, reaproveita o que não mudou e reindexa só o alterado", async () => {
  const emb = fakeEmbedder();
  const r1 = await indexCourses(fakeClient, [{ id: 501, fullname: "2026/2 - Controle Estatístico da Qualidade - GR1-1-1 - 10BSEMI - X" }], emb);
  assert.equal(r1.courses[0]!.course, "Controle Estatístico da Qualidade");
  assert.deepEqual(r1.skipped.map((s) => [s.file, s.reason.slice(0, 20)]), [
    ["quadro.png", "imagem, áudio ou víd"],
    ["ficha.doc", "Formato antigo do Of"],
  ]);
  assert.deepEqual(downloads, ["estimativa.txt", "ficha.doc"], "imagem nem é baixada");
  const idx = (await loadCourseIndex(501))!;
  assert.equal(idx.model, "fake");
  assert.ok(idx.chunks.every((c) => c.vec));
  assert.deepEqual(idx.chunks.map((c) => [c.file, c.where]), [["Descrição da atividade", "Descrição"], ["estimativa.txt", "Texto"]]);

  // segunda rodada sem mudanças: nada baixado, nada novo
  downloads = [];
  const before = emb.calls;
  const r2 = await indexCourses(fakeClient, [{ id: 501, fullname: "X" }], emb);
  assert.equal(r2.newChunks, 0);
  assert.deepEqual(downloads, []);
  assert.equal(emb.calls, before);

  // arquivo alterado + seção nova: só eles são lidos
  fileTime = 200;
  extraSection = { name: "Semana 2", modules: [{ id: 20, name: "Álgebra", modname: "resource", contents: [{ type: "file", filename: "autovalores.txt", filesize: 50, timemodified: 1, fileurl: "https://www.moodle.unisinos.br/webservice/pluginfile.php/1/y/autovalores.txt" }] }] };
  const r3 = await indexCourses(fakeClient, [{ id: 501, fullname: "X" }], emb);
  assert.deepEqual(downloads, ["estimativa.txt", "autovalores.txt"]);
  assert.equal(r3.newChunks, 2);
  assert.equal((await loadCourseIndex(501))!.chunks.length, 3);

  // material removido some do índice
  extraSection = null;
  await indexCourses(fakeClient, [{ id: 501, fullname: "X" }], emb);
  assert.ok(!(await loadCourseIndex(501))!.chunks.some((c) => c.file === "autovalores.txt"));
});

test("sem modelo, indexa só para palavra-chave", async () => {
  const r = await indexCourses(fakeClient, [{ id: 501, fullname: "X" }], null);
  assert.equal(r.withVectors, false);
  assert.ok((await loadCourseIndex(501))!.chunks.every((c) => !c.vec));
});

test("busca: palavra-chave, sentido e híbrida, com filtro de disciplina", async () => {
  const emb = fakeEmbedder();
  extraSection = { name: "Semana 2", modules: [{ id: 20, name: "Álgebra", modname: "resource", contents: [{ type: "file", filename: "autovalores.txt", filesize: 50, timemodified: 1, fileurl: "https://www.moodle.unisinos.br/webservice/pluginfile.php/1/y/autovalores.txt" }] }] };
  await indexCourses(fakeClient, [{ id: 501, fullname: "X" }], emb);
  const chunks = (await loadCourseIndex(501))!.chunks;

  const kw = await searchChunks(chunks, "intervalo de confiança", emb, { mode: "keyword" });
  assert.equal(kw[0]!.chunk.file, "estimativa.txt");
  // "IC" não aparece no texto: palavra-chave não acha, o "sentido" (sinônimo no modelo falso) acha
  assert.equal((await searchChunks(chunks, "IC", emb, { mode: "keyword" })).length, 0);
  const sem = await searchChunks(chunks, "IC", emb, { mode: "semantic" });
  assert.equal(sem[0]!.chunk.file, "estimativa.txt");
  const hy = await searchChunks(chunks, "autovetores", emb);
  assert.equal(hy[0]!.chunk.file, "autovalores.txt");
  assert.equal(hy[0]!.semanticRank, 1);
  assert.deepEqual(await searchChunks(chunks, "intervalo", emb, { courseids: [999] }), []);
});

// ---------- ferramentas ----------

const realFetch = globalThis.fetch;
before(() => {
  globalThis.fetch = (async (url: string | URL | Request) => {
    const u = new URL(String(url));
    const reply = (b: unknown) => new Response(JSON.stringify(b), { headers: { "content-type": "application/json" } });
    if (u.pathname.startsWith("/webservice/pluginfile.php/")) {
      const type = u.pathname.endsWith(".doc") ? "application/msword" : "text/plain";
      return new Response(PDFTXT, { headers: { "content-type": type } });
    }
    const fn = u.searchParams.get("wsfunction");
    if (fn === "core_webservice_get_site_info") return reply({ sitename: "M", siteurl: "https://www.moodle.unisinos.br", userid: 7, username: "a", fullname: "A" });
    if (fn === "core_enrol_get_users_courses") return reply([{ id: 501, shortname: "x", fullname: "2026/2 - Controle Estatístico da Qualidade - GR1-1-1 - 10BSEMI - X", startdate: 0, enddate: 0 }]);
    if (fn === "core_course_get_contents") return reply(SECTIONS());
    return reply({ exception: "x", errorcode: "notmocked", message: String(fn) });
  }) as typeof fetch;
});
after(() => {
  globalThis.fetch = realFetch;
  rmSync(home, { recursive: true, force: true });
});

async function connect(): Promise<ClientT> {
  const server = createServer();
  const client = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}
async function tool(client: ClientT, name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { isError: r.isError === true, text: r.content[0]!.text };
}

test("ferramentas: buscar antes de indexar avisa; indexar e buscar cita arquivo e local", async () => {
  resetSession();
  setEmbedderFactoryForTests(async () => fakeEmbedder(), 5000);
  const client = await connect();

  const early = await tool(client, "moodle_search_materials", { query: "intervalo" });
  assert.equal(early.isError, true);
  assert.match(early.text, /moodle_index_materials/);

  const idx = await tool(client, "moodle_index_materials");
  assert.equal(idx.isError, false, idx.text);
  assert.match(idx.text, /✅ Material indexado/);
  assert.match(idx.text, /Controle Estatístico da Qualidade: 2 trechos/);
  assert.match(idx.text, /quadro\.png .*imagem/);

  const r = JSON.parse((await tool(client, "moodle_search_materials", { query: "o que é intervalo de confiança?" })).text);
  assert.equal(r.results[0].file, "estimativa.txt");
  assert.equal(r.results[0].course, "Controle Estatístico da Qualidade");
  assert.equal(r.results[0].section, "Semana 1 · Inferência");
  assert.match(r.results[0].matchedBy, /palavras \+ sentido/);
  assert.match(r.rule, /Cite a origem/);
});

test("ferramentas: indexação demorada responde na hora e depois entrega o resumo", async () => {
  resetSession();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  setEmbedderFactoryForTests(async () => {
    await gate;
    return fakeEmbedder();
  }, 30);
  const client = await connect();
  const first = await tool(client, "moodle_index_materials");
  assert.match(first.text, /⏳ Indexando/);
  release();
  let done = await tool(client, "moodle_index_materials");
  for (let i = 0; i < 200 && /⏳/.test(done.text); i++) done = await tool(client, "moodle_index_materials");
  assert.match(done.text, /✅ Material indexado/);
});

test("ferramentas: se o modelo não carregar, indexa só por palavra-chave e avisa", async () => {
  resetSession();
  setEmbedderFactoryForTests(async () => {
    throw new Error("sem internet");
  }, 5000);
  const client = await connect();
  const idx = await tool(client, "moodle_index_materials");
  assert.match(idx.text, /só palavra-chave/);
  assert.match(idx.text, /sem internet/);
  const r = JSON.parse((await tool(client, "moodle_search_materials", { query: "intervalo de confiança" })).text);
  assert.equal(r.results[0].file, "estimativa.txt");
  assert.equal(r.results[0].matchedBy, "palavras");
});
