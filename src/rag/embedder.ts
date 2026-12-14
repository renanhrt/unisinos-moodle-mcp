import { cpus } from "node:os";
import { Worker } from "node:worker_threads";
import { MODEL, ensureModel } from "./model.js";

/** Gera vetores normalizados (comprimento 1) para trechos e perguntas. */
export interface Embedder {
  readonly name: string;
  readonly dims: number;
  embedPassages(texts: string[], onProgress?: (done: number) => void): Promise<Float32Array[]>;
  embedQuery(text: string): Promise<Float32Array>;
  close(): Promise<void>;
}

/** Pool de workers com o modelo e5 local. Workers: até 4, deixando núcleos livres. */
export class LocalEmbedder implements Embedder {
  readonly name = MODEL.name;
  readonly dims = MODEL.dims;
  private workers: { worker: Worker; busy: boolean }[] = [];
  private nextId = 0;
  private pending = new Map<number, { resolve: (v: Float32Array[]) => void; reject: (e: Error) => void }>();

  private constructor() {}

  static async create(onProgress: (msg: string) => void = () => {}, count = defaultWorkers()): Promise<LocalEmbedder> {
    const dir = await ensureModel(onProgress);
    onProgress("carregando o modelo de busca");
    const e = new LocalEmbedder();
    const url = new URL("./embed-worker.js", import.meta.url);
    await Promise.all(
      Array.from({ length: count }, () =>
        new Promise<void>((resolve, reject) => {
          const worker = new Worker(url, { workerData: { dir, maxTokens: MODEL.maxTokens } });
          // ociosos, os workers não seguram o processo aberto
          worker.unref();
          worker.once("error", reject);
          worker.on("message", (msg: { ready?: boolean; id?: number; vectors?: Float32Array[]; error?: string }) => {
            if (msg.ready) {
              e.workers.push({ worker, busy: false });
              return resolve();
            }
            const p = e.pending.get(msg.id!);
            if (!p) return;
            e.pending.delete(msg.id!);
            if (msg.error) p.reject(new Error(msg.error));
            else p.resolve(msg.vectors!);
          });
        }),
      ),
    );
    return e;
  }

  private run(texts: string[], slot: { worker: Worker; busy: boolean }): Promise<Float32Array[]> {
    const id = this.nextId++;
    slot.busy = true;
    return new Promise<Float32Array[]>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      slot.worker.postMessage({ id, texts });
    }).finally(() => {
      slot.busy = false;
    });
  }

  async embedPassages(texts: string[], onProgress?: (done: number) => void): Promise<Float32Array[]> {
    const out = new Array<Float32Array>(texts.length);
    const BATCH = 8;
    let next = 0;
    let done = 0;
    await Promise.all(
      this.workers.map(async (slot) => {
        while (next < texts.length) {
          const start = next;
          next += BATCH;
          const batch = texts.slice(start, start + BATCH).map((t) => MODEL.passagePrefix + t);
          const vecs = await this.run(batch, slot);
          vecs.forEach((v, i) => (out[start + i] = v));
          done += vecs.length;
          onProgress?.(done);
        }
      }),
    );
    return out;
  }

  async embedQuery(text: string): Promise<Float32Array> {
    const slot = this.workers.find((w) => !w.busy) ?? this.workers[0]!;
    return (await this.run([MODEL.queryPrefix + text], slot))[0]!;
  }

  async close(): Promise<void> {
    await Promise.all(this.workers.map((w) => w.worker.terminate()));
    this.workers = [];
  }
}

function defaultWorkers(): number {
  return Math.max(1, Math.min(4, cpus().length - 2));
}

export function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}
