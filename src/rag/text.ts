/**
 * Preparação de texto para a busca nos materiais:
 *  - termos para a busca por palavra-chave (sem acento, minúsculas, sem palavras vazias);
 *  - divisão de uma página/slide em trechos de ~1.000 caracteres (~250 tokens), cortando
 *    em parágrafos ou frases, com uma pequena sobreposição entre trechos.
 */

const STOPWORDS = new Set(
  (
    "a o e é de da do das dos em no na nos nas um uma uns umas para por pelo pela pelos pelas com sem " +
    "que se ao aos à às ou como mais menos mas também já não sim seu sua seus suas ele ela eles elas " +
    "isso isto esse essa este esta esses essas aquele aquela lhe lhes me te nos vos meu minha teu tua " +
    "foi ser são era há tem ter está estão sobre entre quando onde qual quais quem cada muito pouco " +
    "the of and to in is for on with as by an be or"
  ).split(" "),
);

export function fold(text: string): string {
  return text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

/** Termos para BM25. Números ficam (ex.: "95", "h0"); letras isoladas e palavras vazias saem. */
export function terms(text: string): string[] {
  return fold(text)
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

/**
 * Divide o texto em trechos de até `max` caracteres, preferindo cortar em parágrafo,
 * depois em frase e por último em espaço. `overlap` caracteres do fim de um trecho
 * se repetem no começo do próximo, para não perder frases cortadas no meio.
 */
export function chunkText(text: string, max = 1000, overlap = 150): string[] {
  const clean = text.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  if (!clean) return [];
  if (clean.length <= max) return [clean];

  const out: string[] = [];
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(clean.length, start + max);
    if (end < clean.length) {
      const window = clean.slice(start, end);
      const cut = [window.lastIndexOf("\n\n"), window.lastIndexOf(". "), window.lastIndexOf("\n"), window.lastIndexOf(" ")].find(
        (i) => i > max * 0.5,
      );
      if (cut !== undefined) end = start + cut + 1;
    }
    out.push(clean.slice(start, end).trim());
    if (end >= clean.length) break;
    // recua para sobrepor, mas sempre avança
    const next = end - overlap;
    const space = clean.indexOf(" ", next);
    start = Math.max(start + 1, space > 0 && space < end ? space + 1 : next);
  }
  return out.filter(Boolean);
}
