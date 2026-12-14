import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DATA_DIR } from "../config.js";

/**
 * Modelo de embeddings multilíngue (entende português), rodando no próprio computador.
 * intfloat/multilingual-e5-small, versão ONNX quantizada (int8) publicada por Xenova.
 * Revisão fixada e hash SHA-256 conferido: um arquivo diferente do esperado é descartado.
 */
export const MODEL = {
  name: "multilingual-e5-small",
  dims: 384,
  /** e5 espera estes prefixos */
  queryPrefix: "query: ",
  passagePrefix: "passage: ",
  maxTokens: 512,
  revision: "761b726dd34fb83930e26aab4e9ac3899aa1fa78",
  repo: "Xenova/multilingual-e5-small",
  files: [
    { remote: "tokenizer.json", local: "tokenizer.json", sha256: "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39" },
    { remote: "tokenizer_config.json", local: "tokenizer_config.json", sha256: "a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b" },
    { remote: "onnx/model_quantized.onnx", local: "model_quantized.onnx", sha256: "f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193" },
  ],
} as const;

export function modelDir(): string {
  return join(DATA_DIR, "models", MODEL.name);
}

async function sha256(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

/** Baixa o modelo na primeira vez (~135 MB). Depois só confere se os arquivos estão lá. */
export async function ensureModel(onProgress: (msg: string) => void = () => {}): Promise<string> {
  const dir = modelDir();
  await mkdir(dir, { recursive: true });
  for (const f of MODEL.files) {
    const path = join(dir, f.local);
    if (await stat(path).catch(() => null)) continue;
    onProgress(`baixando o modelo de busca: ${f.local}`);
    const url = `https://huggingface.co/${MODEL.repo}/resolve/${MODEL.revision}/${f.remote}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(10 * 60_000) });
    if (!res.ok) throw new Error(`Não consegui baixar ${f.local} (HTTP ${res.status}).`);
    const tmp = `${path}.download`;
    await writeFile(tmp, new Uint8Array(await res.arrayBuffer()));
    const got = await sha256(tmp);
    if (got !== f.sha256) {
      await rm(tmp, { force: true });
      throw new Error(`O arquivo ${f.local} baixado não confere com o esperado (hash diferente). Download descartado.`);
    }
    await rename(tmp, path);
  }
  return dir;
}
