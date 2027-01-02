import * as v from "valibot";

const MAX_ITEMS = 10;
/** MAX_ITEMS 件を並べても、コメントの頼みの上限（MAX_NOTE_LENGTH）を超えない長さ */
const MAX_ITEM_LENGTH = 300;

/**
 * `<` と `@` の後に幅の無い空白を挟み、タグ・隠しコメント・呼び出しとして働かせない（関係のない人に知らせが飛ぶ・後ろの文が
 * 畳まれるのを防ぐ）。文字の参照にしないのは、`…` の中でそのまま見えるため
 */
function oneLine(text: string): string {
  const line = text
    .replaceAll(/\s+/gu, " ")
    .trim()
    .replaceAll(/[<@](?=\S)/gu, "$&\u200B");
  return line.length <= MAX_ITEM_LENGTH
    ? line
    : `${line.slice(0, MAX_ITEM_LENGTH - 1).toWellFormed()}…`;
}

/** 入りきらない件数も最後の 1 行で伝える（黙って落とすと、知らせるための仕組みで漏れる） */
function capped(items: string[]): string[] {
  if (items.length <= MAX_ITEMS) return items;
  const shown = items.slice(0, MAX_ITEMS - 1);
  return [...shown, `ほか ${items.length - shown.length} 件（Issue か PR の本文を見てください）`];
}

/** AI の書いた文を、コメントに並べられる形にする。空の項目は捨てる */
export const noteItems = (items: readonly string[]): string[] =>
  capped(items.flatMap((item) => oneLine(item) || []));

/** `/done` の leftovers。文でない項目と空の項目は捨てる */
export const LeftoversSchema = v.pipe(
  v.array(v.unknown()),
  v.transform((items) => noteItems(items.filter((item) => typeof item === "string"))),
);

/** 回が範囲の外にした仕事を、Issue の担当者に知らせるコメントの文 */
export function leftoversNote(run: number, items: readonly string[]): string {
  return [
    `<!-- routines-metrics:leftovers run=${run} -->`,
    "この Issue の**範囲の外にした仕事**が残っています。扱う Issue は、まだありません。",
    "",
    ...items.map((item) => `- ${item}`),
    "",
    "人が次にすること: 要るものを Issue にしてください（自動では作りません）。要らなければ、何もしなくてかまいません。",
  ].join("\n");
}
