/**
 * PR の本文の `配った後:` の行（docs/jobs/implement.md の「証拠を付ける」）の読み手。
 * 本文は PR を書いた AI の文なので、書き損じは捨てずに返し、確かめが黙って消えないようにする。
 */
import { visibleLines } from "./change-class.ts";
import { AFTER_DEPLOY_KINDS, type AfterDeployKind } from "./types.ts";

type AfterDeployLine =
  | { type: "check"; kind: AfterDeployKind; expect: string }
  | { type: "unknown-kind"; name: string; expect: string }
  | { type: "malformed"; line: string };

const NONE = "なし";

/**
 * visibleLines は行頭の囲みしか見ない。そちらを変えると `区分:` の読み方も変わるので、
 * markdown で囲みになる 3 つまでの字下げを、渡す前に外す。
 */
const withFlushFences = (body: string): string => body.replaceAll(/^ {1,3}(?=`{3}|~{3})/gmu, "");

/** 行頭の空白は許さない。許すと、字下げで書いたコードの例を読む */
const LOOKS_LIKE = /^(?!\s)[^\p{L}]*配った後[^\p{L}\p{N}:：]*[:：]/u;

const parse = (line: string): AfterDeployLine | typeof NONE => {
  const text = /^配った後[:：](.*)$/u.exec(line)?.[1]?.trim() ?? "";
  if (text === NONE) return NONE;
  const [head, ...rest] = text.split("—");
  const name = head!.trim();
  const expect = rest.join("—").trim();
  if (name === "" || expect === "") return { type: "malformed", line };
  // 「なし」に文が続く行は、無いのか書き忘れたのかを決められない
  if (name === NONE) return { type: "malformed", line };
  const kind = AFTER_DEPLOY_KINDS.find((id) => id === name);
  return kind === undefined
    ? { type: "unknown-kind", name, expect }
    : { type: "check", kind, expect };
};

/** 行が 1 つも無ければ undefined（書き忘れか、この決まりより前の PR）。「なし」は、ほかの行が無いときだけ返す */
export const afterDeployOf = (body: string): AfterDeployLine[] | typeof NONE | undefined => {
  const found = visibleLines(withFlushFences(body))
    .filter((line) => LOOKS_LIKE.test(line))
    .map(parse);
  if (found.length === 0) return undefined;
  const lines = found.filter((line) => line !== NONE);
  return lines.length === 0 ? NONE : lines;
};
