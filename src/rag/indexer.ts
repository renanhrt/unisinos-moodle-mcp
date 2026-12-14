import { createHash } from "node:crypto";
import { extractContent } from "../extract/index.js";
import type { MoodleClient } from "../moodle/client.js";
import { MoodleError } from "../moodle/client.js";
import { guessMimetype } from "../moodle/files.js";
import { htmlToText, shortCourseName } from "../moodle/format.js";
import type { Embedder } from "./embedder.js";
import { chunkText } from "./text.js";
import { encodeVec, loadCourseIndex, saveCourseIndex, type Chunk, type CourseIndex } from "./store.js";

interface ContentFile {
  type: string;
  filename: string;
  filesize?: number;
  fileurl?: string;
  mimetype?: string;
  timemodified?: number;
}

interface Module {
  id: number;
  name: string;
  modname: string;
  url?: string;
  description?: string;
  uservisible?: boolean;
  contents?: ContentFile[];
}

interface Section {
  name: string;
  summary?: string;
  uservisible?: boolean;
  modules: Module[];
}

/** O que dá para ler. Imagens, áudio e vídeo ficam de fora; .doc/.ppt antigos e PDFs escaneados viram "pulados". */
const SKIP_MIME = /^(image|audio|video)\//;
const MAX_BYTES = 50 * 1024 * 1024;
const MIN_DESCRIPTION = 80;

export interface IndexProgress {
  phase: "preparando" | "lendo" | "vetores" | "pronto" | "erro";
  course?: string;
  filesDone: number;
  filesTotal: number;
  chunksDone: number;
  chunksTotal: number;
  current?: string;
  message?: string;
}

export interface IndexReport {
  courses: { courseid: number; course: string; chunks: number; files: number; reused: number }[];
  newChunks: number;
  skipped: { course: string; file: string; reason: string }[];
  withVectors: boolean;
  seconds: number;
}

interface Source {
  key: string;
  stamp: string;
  section: string;
  activity: string;
  type: string;
  url?: string;
  file?: ContentFile;
  description?: string;
}

function hash(s: string): string {
  return createHash("sha1").update(s).digest("hex").slice(0, 16);
}

/** Chave estável de um arquivo do Moodle: a URL sem token nem parâmetros. */
function fileKey(fileurl: string): string {
  const u = new URL(fileurl);
  return u.origin + u.pathname.replace("/webservice/pluginfile.php", "/pluginfile.php");
}

export function collectSources(sections: Section[]): Source[] {
  const out: Source[] = [];
  for (const s of sections) {
    if (s.uservisible === false) continue;
    const summary = htmlToText(s.summary);
    if (summary.length >= MIN_DESCRIPTION) {
      out.push({ key: `section:${hash(s.name)}`, stamp: hash(summary), section: s.name, activity: s.name, type: "section", description: summary });
    }
    for (const m of s.modules) {
      if (m.uservisible === false) continue;
      const desc = htmlToText(m.description);
      if (desc.length >= MIN_DESCRIPTION) {
        out.push({ key: `desc:${m.id}`, stamp: hash(desc), section: s.name, activity: m.modname === "label" ? "Aviso na página" : m.name, type: m.modname, url: m.url, description: desc });
      }
      for (const f of m.contents ?? []) {
        if (f.type !== "file" || !f.fileurl) continue;
        out.push({
          key: fileKey(f.fileurl),
          stamp: `${f.timemodified ?? 0}:${f.filesize ?? 0}`,
          section: s.name,
          activity: m.name,
          type: m.modname,
          url: m.url,
          file: f,
        });
      }
    }
  }
  // o mesmo arquivo pode aparecer duas vezes (ex.: pasta e recurso): fica a primeira
  const seen = new Set<string>();
  return out.filter((x) => !seen.has(x.key) && seen.add(x.key));
}

/** Texto que vai para a busca: etiqueta de contexto + conteúdo. */
export function chunkHeader(c: Pick<Chunk, "course" | "section" | "activity" | "file" | "where">): string {
  return [c.course, c.section, c.activity, c.file, c.where].filter(Boolean).join(" · ");
}

export function searchableText(c: Chunk, withHeader = true): string {
  return withHeader ? `${chunkHeader(c)}\n${c.text}` : c.text;
}

/**
 * Indexa (ou atualiza) as disciplinas: lê só o que é novo ou mudou, reaproveita o resto,
 * gera vetores para os trechos novos e salva um índice por disciplina.
 */
export async function indexCourses(
  client: MoodleClient,
  courses: { id: number; fullname: string }[],
  embedder: Embedder | null,
  onProgress: (p: IndexProgress) => void = () => {},
  opts: { rebuild?: boolean } = {},
): Promise<IndexReport> {
  const started = Date.now();
  const progress: IndexProgress = { phase: "preparando", filesDone: 0, filesTotal: 0, chunksDone: 0, chunksTotal: 0 };
  const report: IndexReport = { courses: [], newChunks: 0, skipped: [], withVectors: !!embedder, seconds: 0 };

  // 1) o que existe em cada disciplina
  const plans = [];
  for (const c of courses) {
    const course = shortCourseName(c.fullname) ?? c.fullname;
    const sections = await client.call<Section[]>("core_course_get_contents", { courseid: c.id });
    const sources = collectSources(sections);
    const old = opts.rebuild ? null : await loadCourseIndex(c.id);
    const reusable = old && old.model === (embedder?.name ?? old.model) ? old : null;
    const todo = sources.filter((s) => !reusable || reusable.sources[s.key]?.stamp !== s.stamp);
    plans.push({ c, course, sources, old: reusable, todo });
    progress.filesTotal += todo.length;
  }

  // 2) ler o que mudou
  const newChunks: Chunk[][] = [];
  progress.phase = "lendo";
  for (const plan of plans) {
    progress.course = plan.course;
    const chunks: Chunk[] = [];
    const stamps: CourseIndex["sources"] = {};
    for (const s of plan.todo) {
      const label = s.file?.filename ?? `Descrição: ${s.activity}`;
      progress.current = label;
      onProgress({ ...progress });
      let parts: { label: string; text: string }[] = [];
      let skipped: string | undefined;
      try {
        if (s.description) {
          parts = [{ label: "Descrição", text: s.description }];
        } else {
          const f = s.file!;
          const mime = guessMimetype(f.filename, f.mimetype);
          if (SKIP_MIME.test(mime)) skipped = "imagem, áudio ou vídeo";
          else if ((f.filesize ?? 0) > MAX_BYTES) skipped = "arquivo grande demais";
          else {
            const { bytes, contentType } = await client.downloadFile(f.fileurl!);
            const content = await extractContent(bytes, guessMimetype(f.filename, contentType ?? f.mimetype));
            if (content.kind === "text") parts = content.parts;
            else skipped = content.kind === "image" ? "imagem" : content.reason;
          }
        }
      } catch (err) {
        if (err instanceof MoodleError && err.isAuthError) throw err;
        skipped = `erro ao ler: ${err instanceof Error ? err.message : String(err)}`;
      }
      stamps[s.key] = skipped ? { stamp: s.stamp, skipped } : { stamp: s.stamp };
      if (skipped) report.skipped.push({ course: plan.course, file: label, reason: skipped });
      for (const p of parts) {
        for (const text of chunkText(p.text)) {
          chunks.push({
            source: s.key,
            courseid: plan.c.id,
            course: plan.course,
            section: s.section,
            activity: s.activity,
            type: s.type,
            file: s.file?.filename ?? "Descrição da atividade",
            where: p.label,
            url: s.url,
            text,
          });
        }
      }
      progress.filesDone++;
    }
    newChunks.push(chunks);
    (plan as typeof plan & { stamps: typeof stamps }).stamps = stamps;
  }

  // 3) vetores só para os trechos novos
  const all = newChunks.flat();
  progress.chunksTotal = all.length;
  if (embedder && all.length) {
    progress.phase = "vetores";
    progress.current = undefined;
    onProgress({ ...progress });
    const vecs = await embedder.embedPassages(
      all.map((c) => searchableText(c)),
      (done) => {
        progress.chunksDone = done;
        onProgress({ ...progress });
      },
    );
    all.forEach((c, i) => (c.vec = encodeVec(vecs[i]!)));
  }

  // 4) juntar com o que foi reaproveitado e salvar
  for (const [i, plan] of plans.entries()) {
    const stamps = (plan as typeof plan & { stamps: CourseIndex["sources"] }).stamps;
    const live = new Set(plan.sources.map((s) => s.key));
    const changed = new Set(plan.todo.map((s) => s.key));
    const kept = (plan.old?.chunks ?? []).filter((c) => live.has(c.source) && !changed.has(c.source));
    const keptSources = Object.fromEntries(Object.entries(plan.old?.sources ?? {}).filter(([k]) => live.has(k) && !changed.has(k)));
    const idx: CourseIndex = {
      version: 1,
      model: embedder?.name ?? null,
      courseid: plan.c.id,
      course: plan.course,
      updatedAt: new Date().toISOString(),
      sources: { ...keptSources, ...stamps },
      chunks: [...kept, ...newChunks[i]!],
    };
    report.courses.push({ courseid: plan.c.id, course: plan.course, chunks: idx.chunks.length, files: plan.sources.length, reused: plan.sources.length - plan.todo.length });
    await saveCourseIndex(idx);
  }
  report.newChunks = all.length;
  report.seconds = Math.round((Date.now() - started) / 1000);
  progress.phase = "pronto";
  onProgress({ ...progress });
  return report;
}
