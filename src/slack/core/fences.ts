import { closesFence, type Fence, fenceOf } from "../../github/core/prose.ts";

/**
 * text: 囲みの外の行・start と end: 囲みの始まりと閉じの行・fenced: 囲みの中の行。
 * raw は元の markdown のまま、shown は隠しコメントを除いた文。行をまたぐ隠しコメントは、前後の文とつなげて 1 つの text にする
 * （raw は改行を含む）ので、どの行の raw も、それだけを読み直して同じに読める
 */
type MarkdownLine = {
  kind: "text" | "start" | "fenced" | "end";
  raw: string;
  shown: string;
};

/** 文中のコード（同じ数のバッククォートで挟む）を先に読み、中の「<!--」を隠しコメントの始まりと読まない */
const CODE_OR_COMMENT = /(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|<!--/gu;
const COMMENT_START = "<!--";
const COMMENT_END = "-->";

/** 次の行へ続くもの。隠しコメントの raw と before は、始まりの行からの元の文と、始まりの前にあった文 */
type Hidden = { kind: "comment"; raw: string; before: string };
type Open = Fence | Hidden | null;
/** line は、その行で終わったもの（隠しコメントの途中では null） */
type Read = { line: MarkdownLine | null; open: Open };

function commentStart(line: string): number {
  for (const m of line.matchAll(CODE_OR_COMMENT)) if (m[0] === COMMENT_START) return m.index;
  return -1;
}

/** 隠しコメントを除く。closed は、行の終わりで隠しコメントが閉じているか */
function dropComments(line: string): { shown: string; closed: boolean } {
  let shown = "";
  let rest = line;
  for (let start = commentStart(rest); start !== -1; start = commentStart(rest)) {
    shown += rest.slice(0, start);
    const end = rest.indexOf(COMMENT_END, start + COMMENT_START.length);
    if (end === -1) return { shown, closed: false };
    rest = rest.slice(end + COMMENT_END.length);
  }
  return { shown: shown + rest, closed: true };
}

function readFenced(raw: string, open: Fence): Read {
  const end = closesFence(raw, open);
  return { line: { kind: end ? "end" : "fenced", raw, shown: raw }, open: end ? null : open };
}

/** 囲みの外で終わった行。囲みの始まりなら、囲みに入る */
function finish(raw: string, shown: string): Read {
  const fence = fenceOf(shown);
  return { line: { kind: fence === null ? "text" : "start", raw, shown }, open: fence };
}

/** 囲みの外の行。raw と before は、前の行から続く隠しコメントの分を含む */
function readOutside(line: string, raw: string, before: string): Read {
  const read = dropComments(line);
  const shown = before + read.shown;
  return read.closed
    ? finish(raw, shown)
    : { line: null, open: { kind: "comment", raw, before: shown } };
}

function readLine(line: string, open: Open): Read {
  if (open?.kind === "fence") return readFenced(line, open);
  if (open !== null) return readOutside(COMMENT_START + line, `${open.raw}\n${line}`, open.before);
  // 隠しコメントを先に除くと、囲みの始まりの行の「<!--」を始まりと読んでしまう
  return fenceOf(line) === null ? readOutside(line, line, "") : finish(line, line);
}

/** 行の順に読み、囲みと隠しコメントを見分ける。どちらも、閉じていなければ終わりまで続く */
export function readMarkdown(markdown: string): MarkdownLine[] {
  const out: MarkdownLine[] = [];
  let open: Open = null;
  for (const line of markdown.split(/\r?\n/u)) {
    const read: Read = readLine(line, open);
    if (read.line !== null) out.push(read.line);
    open = read.open;
  }
  if (open?.kind === "comment") out.push({ kind: "text", raw: open.raw, shown: open.before });
  return out;
}
