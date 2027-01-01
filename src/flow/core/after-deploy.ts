/**
 * PR の本文の `配った後:` の行（docs/jobs/implement.md の「配った後に確かめること」）の読み手。
 * 本文は PR を書いた AI の文なので、書き損じは捨てずに返し、確かめが黙って消えないようにする。
 */
import { visibleLines } from "./change-class.ts";
import { AFTER_DEPLOY_KINDS, type AfterDeployKind } from "./types.ts";

type AfterDeployLine =
  | { type: "check"; kind: AfterDeployKind; expect: string }
  | { type: "unknown-kind"; name: string; expect: string }
  | { type: "malformed"; line: string };

const NONE = "なし";

const OPENS = /^ {0,3}((?:[-*+]|\d+[.)]) +)?(`{3,}(?!.*`)|~{3,})/u;

const closes = (line: string, mark: string): boolean => {
  const text = line.trim();
  return text.startsWith(mark) && text === mark.charAt(0).repeat(text.length);
};

type Fence = { mark: string; inItem: boolean };

const openedBy = (line: string): Fence | undefined => {
  const [, item, mark] = OPENS.exec(line) ?? [];
  return mark === undefined ? undefined : { mark, inItem: item !== undefined };
};

/** 箇条書きの中の囲みは、閉じる印が無くても、行頭から書いた行で終わる */
const holds = (fence: Fence | undefined, line: string): fence is Fence =>
  fence !== undefined && !(fence.inItem && /^\S/u.test(line));

/** visibleLines が残す、字下げした囲みと箇条書きの中の囲みを除く。visibleLines のほうを直すと、`区分:` の読み方も変わる */
const outsideFences = (lines: string[]): string[] => {
  let fence: Fence | undefined;
  return lines.filter((line) => {
    if (holds(fence, line)) {
      if (closes(line, fence.mark)) fence = undefined;
      return false;
    }
    fence = openedBy(line);
    return fence === undefined;
  });
};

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
  const found = outsideFences(visibleLines(body))
    .filter((line) => LOOKS_LIKE.test(line))
    .map(parse);
  if (found.length === 0) return undefined;
  const lines = found.filter((line) => line !== NONE);
  return lines.length === 0 ? NONE : lines;
};
