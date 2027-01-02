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

const HEADING = /^ {0,3}(#{1,6})\s(.*)/u;
const ITEM_MARK = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ x]\](?:\s+|$))?/iu;

/** 本文を読んだ 1 行（読むのは slack/core/fences.ts。flow はほかのモジュールを読めないので、読んだ後の行を受け取る） */
type BodyLine = { kind: string; shown: string };

/** 箇条書きとチェックの印を除いた文 */
const wordsOf = (text: string): string => text.replace(ITEM_MARK, "").trim();

/** コードの囲みの中の `#` は見出しと読まない（節がそこで切れて、後ろの書き換えを見落とすため） */
function headingOf({ kind, shown }: BodyLine): { level: number; name: string } {
  const [, marks = "", name = ""] = (kind === "text" && HEADING.exec(shown)) || [];
  return { level: marks.length, name: name.trim() };
}

const SCOPE = ["目的", "受入条件"];

/** その名前の見出しの下の文を、見出しごとに返す（次の同じ深さか浅い見出しまで。SCOPE の見出しは前の版の写しがありうるので、深くても切る） */
function sectionsOf(lines: readonly BodyLine[], name: string): string[][] {
  const heads = lines.map(headingOf);
  return heads.flatMap((head, at) => {
    if (head.name !== name) return [];
    const ends = (h: typeof head): boolean => h.level <= head.level || SCOPE.includes(h.name);
    const end = heads.findIndex((h, i) => i > at && h.level > 0 && ends(h));
    const under = lines.slice(at + 1, end === -1 ? lines.length : end);
    return [under.map((l) => wordsOf(l.shown)).filter((words) => words !== "")];
  });
}

/** 「目的」「受入条件」の見える文が同じか。どちらかの見出しか、最初の見出しの中身が無ければ、同じと言えない */
export const sameScope = (before: readonly BodyLine[], now: readonly BodyLine[]): boolean =>
  SCOPE.every((name) => {
    const [was, is] = [before, now].map((lines) => sectionsOf(lines, name));
    return is?.[0]?.[0] !== undefined && JSON.stringify(was) === JSON.stringify(is);
  });

/**
 * 残りの受入条件が、どれも Issue の「受入条件」の見える行か。見出しのすぐ下の行だけを今の条件とみて、次の見出しからは、深くても読まない
 * （`### 前の版` のような名前で残した古い条件と、今の条件を分けた小見出しを、名前から見分けられないため）
 */
export function inCriteria(lines: readonly BodyLine[], { criteria }: Remaining): boolean {
  const heads = lines.map(headingOf);
  const from = heads.findIndex(({ name }) => name === "受入条件");
  const end = heads.findIndex(({ level }, i) => i > from && level > 0);
  const now = from === -1 ? [] : lines.slice(from + 1, end === -1 ? lines.length : end);
  const known = new Set(now.map((l) => wordsOf(l.shown)).filter((words) => words !== ""));
  return criteria.every((criterion) => known.has(wordsOf(criterion)));
}

/** 残りの受入条件が、前の残りから減ったか。前に無かったものが入れ替わりで入ったら、減ったと数えない */
export function reduced(before: Remaining, now: Remaining): boolean {
  const left = new Set(now.criteria.map(wordsOf));
  const had = new Set(before.criteria.map(wordsOf));
  return left.size < had.size && [...left].every((criterion) => had.has(criterion));
}
