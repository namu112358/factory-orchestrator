/** SQL を文に分ける。純な関数だけを置く（マイグレーションの見積もり scripts/d1-writes.ts が使う）。 */

/** 1 つの文。text は注釈を除いた文、masked は文字列の中身を空にした文（キーワードを探す用） */
export type Statement = { text: string; masked: string };

/** 読んだひとまとまり。next は次に読む位置 */
type Piece = Statement & { next: number };

const isTriggerStart = (masked: string): boolean =>
  /^\s*CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\b/iu.test(masked);

/** `;` で文が終わるか。CREATE TRIGGER の本体の `;` は、END の後でなければ文の途中 */
const endsStatement = (masked: string): boolean =>
  !isTriggerStart(masked) || /\bEND\s*$/iu.test(masked);

/** 注釈の後の位置。閉じていなければ終わりまで。注釈の頭でなければ null */
const commentEnd = (sql: string, start: number): number | null => {
  if (sql.startsWith("--", start)) {
    const end = sql.indexOf("\n", start);
    return end === -1 ? sql.length : end;
  }
  if (sql.startsWith("/*", start)) {
    const end = sql.indexOf("*/", start + 2);
    return end === -1 ? sql.length : end + 2;
  }
  return null;
};

/** 引用の頭の文字 → 閉じの文字 */
const CLOSE_OF: ReadonlyMap<string, string> = new Map([
  ["'", "'"],
  ['"', '"'],
  ["`", "`"],
  ["[", "]"],
]);

/** 引用の閉じの後の位置。閉じていなければ終わりまで */
const quoteEnd = (sql: string, start: number, close: string): number => {
  // '' と "" は中の引用符
  const inner = close === "'" || close === '"' ? close : null;
  let end = sql.indexOf(close, start + 1);
  while (end !== -1 && sql[end + 1] === inner) end = sql.indexOf(close, end + 2);
  return end === -1 ? sql.length : end + 1;
};

/** 注釈・引用・ほかの 1 文字のどれかを読む */
const readPiece = (sql: string, start: number): Piece => {
  const afterComment = commentEnd(sql, start);
  if (afterComment !== null) return { text: " ", masked: " ", next: afterComment };
  const c = sql[start]!;
  const close = CLOSE_OF.get(c);
  if (close === undefined) return { text: c, masked: c, next: start + 1 };
  const next = quoteEnd(sql, start, close);
  const text = sql.slice(start, next);
  // 文字列は中身を空に、引用した名前はそのまま（名前として読む）
  return { text, masked: c === "'" ? "''" : text, next };
};

/**
 * SQL を文に分ける。`--`・`/* *\/` の注釈は除き、文字列（'…'）・引用した名前（"…"・`…`・[…]）の中の `;` では
 * 区切らない。CREATE TRIGGER の本体の `;` は、END の後の `;` まで区切らない。
 */
export const splitStatements = (sql: string): Statement[] => {
  const out: Statement[] = [];
  let text = "";
  let masked = "";
  const flush = (): void => {
    if (text.trim() !== "") out.push({ text: text.trim(), masked: masked.trim() });
    text = "";
    masked = "";
  };
  let i = 0;
  while (i < sql.length) {
    const piece = readPiece(sql, i);
    i = piece.next;
    if (piece.text === ";" && endsStatement(masked)) {
      flush();
      continue;
    }
    text += piece.text;
    masked += piece.masked;
  }
  flush();
  return out;
};
