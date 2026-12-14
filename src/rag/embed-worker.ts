// Worker que gera embeddings. Cada worker carrega o próprio modelo: o onnxruntime-web
// (WebAssembly) roda em uma thread só dentro do Node, então paralelizamos com vários workers.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import * as ort from "onnxruntime-web/wasm";
import { Tokenizer } from "@huggingface/tokenizers";

interface Job {
  id: number;
  texts: string[];
}

const { dir, maxTokens } = workerData as { dir: string; maxTokens: number };
ort.env.wasm.numThreads = 1;

const tokenizer = new Tokenizer(
  JSON.parse(await readFile(join(dir, "tokenizer.json"), "utf8")),
  JSON.parse(await readFile(join(dir, "tokenizer_config.json"), "utf8")),
);
const session = await ort.InferenceSession.create(new Uint8Array(await readFile(join(dir, "model_quantized.onnx"))));

async function embed(text: string): Promise<Float32Array> {
  const enc = tokenizer.encode(text);
  const n = Math.min(enc.ids.length, maxTokens);
  const shape = [1, n];
  const feeds: Record<string, ort.Tensor> = {
    input_ids: new ort.Tensor("int64", BigInt64Array.from(enc.ids.slice(0, n), BigInt), shape),
    attention_mask: new ort.Tensor("int64", BigInt64Array.from(enc.attention_mask.slice(0, n), BigInt), shape),
  };
  if (session.inputNames.includes("token_type_ids")) feeds.token_type_ids = new ort.Tensor("int64", new BigInt64Array(n), shape);
  const out = await session.run(feeds);
  const hidden = out[session.outputNames[0]!]!;
  const [, len, dims] = hidden.dims as number[];
  const data = hidden.data as Float32Array;
  // média dos tokens (mean pooling) + normalização: o produto escalar vira similaridade de cosseno
  const v = new Float32Array(dims!);
  for (let i = 0; i < len!; i++) for (let d = 0; d < dims!; d++) v[d] += data[i * dims! + d]!;
  let norm = 0;
  for (let d = 0; d < dims!; d++) {
    v[d]! /= len!;
    norm += v[d]! * v[d]!;
  }
  norm = Math.sqrt(norm) || 1;
  for (let d = 0; d < dims!; d++) v[d]! /= norm;
  return v;
}

parentPort!.on("message", async (job: Job) => {
  try {
    const vectors: Float32Array[] = [];
    for (const t of job.texts) vectors.push(await embed(t));
    parentPort!.postMessage({ id: job.id, vectors }, vectors.map((v) => v.buffer as ArrayBuffer));
  } catch (err) {
    parentPort!.postMessage({ id: job.id, error: err instanceof Error ? err.message : String(err) });
  }
});
parentPort!.postMessage({ ready: true });
