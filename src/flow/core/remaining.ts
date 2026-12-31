/**
 * 分けた PR の残り（同じ Issue で続ける分）の形と、Issue の本文との突き合わせ。残りが Issue の範囲の中かを文章から推し量らず、
 * 「受入条件」の行と文字どおりに比べる
 */
import * as v from "valibot";

import { record } from "./schema.ts";

const line = v.pipe(v.string(), v.trim(), v.minLength(1));

/** files は空でも受ける（形の不一致と、触るファイルが分からないことを、待つ理由で分けるため） */
const RemainingSchema = record({
  criteria: v.pipe(v.array(line), v.minLength(1)),
  next: line,
  files: v.array(line),
  /** 人の操作・答え・配った後の確かめが要るか */
  human: v.boolean(),
});

export type Remaining = v.InferOutput<typeof RemainingSchema>;

export function parseRemaining(input: unknown): Remaining | null {
  const read = v.safeParse(RemainingSchema, input);
  return read.success ? read.output : null;
}

const HEADING = /^ {0,3}(#{1,6})\s/u;
const FENCE_OPEN = /^\s*(?:(?:[-*+]|\d+[.)])\s+)*(`{3,}(?!.*`)|~{3,})/u;
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})\s*$/u;
const ITEM_MARK = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ x]\](?:\s+|$))?/iu;

/** 箇条書きとチェックの印を除いた文 */
const wordsOf = (text: string): string => text.replace(ITEM_MARK, "").trim();

const fenceAfter = (text: string, fence: string): string => {
  if (fence === "") return FENCE_OPEN.exec(text)?.[1] ?? "";
  return FENCE_CLOSE.exec(text)?.[1]?.startsWith(fence) === true ? "" : fence;
};

/** コードの囲みの中の `#` は見出しと読まない（節がそこで切れて、後ろの書き換えを見落とすため） */
function linesOf(body: string): { text: string; level: number }[] {
  let fence = "";
  return body.split(/\r?\n/u).map((text) => {
    const level = fence === "" ? (HEADING.exec(text)?.[1]?.length ?? 0) : 0;
    fence = fenceAfter(text, fence);
    return { text, level };
  });
}

/** その名前の見出しの下の文を、見出しごとに返す（次の同じ深さか浅い見出しまで）。中身の無い見出しは、無いものとする */
function sectionsOf(body: string, name: string): string[][] {
  const lines = linesOf(body);
  return lines.flatMap(({ text, level }, at) => {
    if (level === 0 || text.trim().slice(level).trim() !== name) return [];
    const rest = lines.slice(at + 1);
    const end = rest.findIndex((l) => l.level > 0 && l.level <= level);
    const under = rest.slice(0, end === -1 ? rest.length : end).map((l) => wordsOf(l.text));
    return under.some((words) => words !== "") ? [under.filter((words) => words !== "")] : [];
  });
}

const CRITERIA = "受入条件";

/** 「目的」「受入条件」の文が同じか。どちらかの見出しが無ければ、同じと言えない */
export const sameScope = (before: string, now: string): boolean =>
  ["目的", CRITERIA].every((name) => {
    const [was, is] = [before, now].map((body) => JSON.stringify(sectionsOf(body, name)));
    return is !== "[]" && was === is;
  });

/** 残りの受入条件が、どれも Issue の「受入条件」の見える行か（隠しコメントは読まない）。同じ名前の見出しが後ろにもあれば、前の版の写しとみて読まない */
export function inCriteria(body: string, { criteria }: Remaining): boolean {
  const known = new Set(sectionsOf(body.replaceAll(/<!--[\s\S]*?-->/gu, ""), CRITERIA)[0]);
  return criteria.every((criterion) => known.has(wordsOf(criterion)));
}

/** 残りの受入条件が、前の残りから減ったか。前に無かったものが入れ替わりで入ったら、減ったと数えない */
export function reduced(before: Remaining, now: Remaining): boolean {
  const left = new Set(now.criteria.map(wordsOf));
  const had = new Set(before.criteria.map(wordsOf));
  return left.size < had.size && [...left].every((criterion) => had.has(criterion));
}
