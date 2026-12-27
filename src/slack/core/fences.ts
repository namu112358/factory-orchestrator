import { closesFence, type Fence, fenceOf } from "../../github/core/prose.ts";

/**
 * text: 囲みの外の行・start と end: 囲みの始まりと閉じの行・fenced: 囲みの中の行。
 * shown は隠しコメントを除いた文で、行をまたぐ隠しコメントは、前後の文とつなげて 1 つの text にする。
 * 閉じていない「<!--」が文字として残ることがあるので、shown をつなげて読み直さない（別の段落の「-->」で閉じてしまう）
 */
export type MarkdownLine = { kind: "text" | "start" | "fenced" | "end"; shown: string };

/** 文中のコード（同じ数のバッククォートで挟む）を先に読み、中の「<!--」を隠しコメントの始まりと読まない */
const CODE_OR_COMMENT = /(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|<!--/gu;
const COMMENT_START = "<!--";
const COMMENT_END = "-->";

/** 行の頭の「<!--」は HTML のブロックになり、段落の終わりを越えて続く（CommonMark） */
const BLOCK_COMMENT = /^ {0,3}<!--/u;

const QUOTES = /^(?: {0,3}> ?)*/u;
/** 字下げと箇条書きの記号。この幅より浅い行は、同じ項目の中身ではない */
const ITEM_PREFIX = /^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*/u;
const ATX_HEADING = /^ {0,3}#{1,6}(?:\s|$)/u;
const ITEM = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:\s|$)/u;
/** 段落を終わらせる行。番号の箇条書きは、1 から始まるものだけが段落に割り込める（CommonMark） */
const PARAGRAPH_ENDS = [
  /^\s*$/u,
  ATX_HEADING,
  /^ {0,3}(?:=+|-+)\s*$/u,
  /^ {0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/u,
  /^ {0,3}>/u,
  /^ {0,3}(?:[-*+]|1[.)])\s+\S/u,
  BLOCK_COMMENT,
];

/** 次の行へ続くもの。隠しコメントの before は、始まりの前にあった文 */
type Hidden = { kind: "comment"; before: string };
type Open = Fence | Hidden | null;
/** line は、その行で終わったもの（隠しコメントの途中では null） */
type Read = { line: MarkdownLine | null; open: Open };

function commentStart(line: string): number {
  for (const m of line.matchAll(CODE_OR_COMMENT)) if (m[0] === COMMENT_START) return m.index;
  return -1;
}

/** from の後ろで最初に、段落が終わるか「-->」が出る行。prefix は、from の行の引用の深さと箇条書きの幅 */
function paragraphStop(
  lines: string[],
  from: number,
  prefix: { depth: number; width: number },
): { at: number; closes: boolean } {
  const sameQuote = new RegExp(`^(?: {0,3}> ?){0,${prefix.depth}}`, "u");
  for (let at = from + 1; at < lines.length; at++) {
    const next = lines[at] ?? "";
    const line = next.replace(sameQuote, "");
    const indent = line.length - line.trimStart().length;
    const text = line.slice(Math.min(indent, prefix.width));
    const sibling = indent < prefix.width && ITEM.test(text);
    if (sibling || fenceOf(text) !== null || PARAGRAPH_ENDS.some((end) => end.test(text))) {
      return { at, closes: false };
    }
    if (next.includes(COMMENT_END)) return { at, closes: true };
  }
  return { at: lines.length, closes: false };
}

/**
 * 行の途中の「<!--」が、同じ段落（見出しはその行だけ）の後ろの行で閉じるかを答える。
 * 閉じない「<!--」の並ぶ長い段落を行ごとに終わりまで読むと、行数の 2 乗の時間がかかるので、見つけた行を覚える
 */
function paragraphCloser(lines: string[]): (from: number) => boolean {
  const stops = new Map<string, { at: number; closes: boolean }>();
  return (from) => {
    const line = lines[from] ?? "";
    const quotes = QUOTES.exec(line)?.[0] ?? "";
    const inner = line.slice(quotes.length);
    const width = ITEM_PREFIX.exec(inner)?.[0].length ?? 0;
    if (ATX_HEADING.test(inner.slice(width))) return false;
    const depth = quotes.split(">").length - 1;
    const key = `${depth}:${width}`;
    const known = stops.get(key);
    const stop =
      known !== undefined && from < known.at ? known : paragraphStop(lines, from, { depth, width });
    stops.set(key, stop);
    return stop.closes;
  };
}

/**
 * 隠しコメントを除く。closed は、行の終わりで隠しコメントが閉じているか。
 * 行の途中で始まり、同じ段落で閉じない「<!--」は、GitHub と同じく文字として残す
 */
function dropComments(
  line: string,
  closesLater: () => boolean,
): { shown: string; closed: boolean } {
  let shown = "";
  let rest = line;
  let block = BLOCK_COMMENT.test(line);
  for (let start = commentStart(rest); start !== -1; start = commentStart(rest)) {
    const end = rest.indexOf(COMMENT_END, start + COMMENT_START.length);
    if (end === -1 && !block && !closesLater()) break;
    shown += rest.slice(0, start);
    if (end === -1) return { shown, closed: false };
    rest = rest.slice(end + COMMENT_END.length);
    block = false;
  }
  return { shown: shown + rest, closed: true };
}

function readFenced(line: string, open: Fence): Read {
  const end = closesFence(line, open);
  return { line: { kind: end ? "end" : "fenced", shown: line }, open: end ? null : open };
}

/** 囲みの外で終わった行。囲みの始まりなら、囲みに入る */
function finish(shown: string): Read {
  const fence = fenceOf(shown);
  return { line: { kind: fence === null ? "text" : "start", shown }, open: fence };
}

/** 囲みの外の行。before は、前の行から続く隠しコメントの前にあった文 */
function readOutside(line: string, before: string, closesLater: () => boolean): Read {
  const read = dropComments(line, closesLater);
  const shown = before + read.shown;
  return read.closed ? finish(shown) : { line: null, open: { kind: "comment", before: shown } };
}

function readLine(line: string, open: Open, closesLater: () => boolean): Read {
  if (open?.kind === "fence") return readFenced(line, open);
  // 続いている隠しコメントは、足した「<!--」が行の頭に来るので、閉じるまで続く
  if (open !== null) return readOutside(COMMENT_START + line, open.before, closesLater);
  // 隠しコメントを先に除くと、囲みの始まりの行の「<!--」を始まりと読んでしまう
  return fenceOf(line) === null ? readOutside(line, "", closesLater) : finish(line);
}

/** 行の順に読み、囲みと隠しコメントを見分ける。囲みと、行の頭で始まる隠しコメントは、閉じていなければ終わりまで続く */
export function readMarkdown(markdown: string): MarkdownLine[] {
  const out: MarkdownLine[] = [];
  const lines = markdown.split(/\r?\n/u);
  const closes = paragraphCloser(lines);
  let open: Open = null;
  for (const [index, line] of lines.entries()) {
    const read: Read = readLine(line, open, () => closes(index));
    if (read.line !== null) out.push(read.line);
    open = read.open;
  }
  if (open?.kind === "comment") out.push({ kind: "text", shown: open.before });
  return out;
}
