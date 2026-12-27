/** 字下げと箇条書きの印。箇条書きの行から始まる囲み（「- ```sh」）も読む */
const LINE_HEAD = String.raw`[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*`;
/** 1 行で閉じる「```x```」は囲みの始まりにしない */
const FENCE_MARK = "(?:`{3,}(?!.*`)|~{3,})";
const FENCE = new RegExp(`^(${LINE_HEAD})(${FENCE_MARK})`, "u");
/** 文中のコード。中の「<!--」を隠しコメントの始まりと読まない */
const CODE_SPAN = /(?<!`)`[^`\n]+`(?!`)/gu;
const COMMENT_START = "<!--";
const CLOSED_COMMENT = /<!--[\s\S]*?-->/gu;

export type Fence = { kind: "fence"; mark: string; indent: number };
/** 次の行へ続くもの。隠しコメントの before は、その前にあった文（閉じた後の文とつなげて 1 行にする） */
type Open = Fence | { kind: "comment"; before: string } | null;

export function fenceOf(line: string): Fence | null {
  const [, { length: indent } = "", mark] = FENCE.exec(line) ?? [];
  return mark === undefined ? null : { kind: "fence", mark, indent };
}

export function closesFence(line: string, fence: Fence): boolean {
  const end = fenceOf(line);
  if (end === null || line.trim() !== end.mark) return false;
  // それより深い字下げの「```」は、GitHub では囲みの中身
  return end.mark.startsWith(fence.mark) && end.indent <= fence.indent + 3;
}

/** text は、その行で終わった文（囲みの中・隠しコメントの途中では null） */
type Read = { text: string | null; open: Open };

const startFence = (fence: Fence): Read => ({ text: null, open: fence });

/** 囲みの外の行から隠しコメントを除く。before は、前の行から続く隠しコメントの前にあった文 */
function readComments(line: string, before = ""): Read {
  const [head = "", ...rest] = line.replaceAll(CLOSED_COMMENT, "").split(COMMENT_START);
  const text = before + head;
  if (rest.length > 0) return { text: null, open: { kind: "comment", before: text } };
  const fence = fenceOf(text);
  return fence === null ? { text, open: null } : startFence(fence);
}

function readLine(line: string, open: Open): Read {
  if (open?.kind === "fence") return { text: null, open: closesFence(line, open) ? null : open };
  if (open !== null) return readComments(COMMENT_START + line, open.before);
  // 隠しコメントを先に除くと、囲みの始まりの行の「<!--」を始まりと読んでしまう
  const fence = fenceOf(line);
  return fence === null ? readComments(line) : startFence(fence);
}

/**
 * 例として書いた参照を拾わないよう、文中のコード・隠しコメント・コードの囲みを除いた行。
 * 囲みの中の「<!--」と、隠しコメントの中の囲みの印は、どちらも始まりと読まない（後ろの本文まで消さないように、行の順に読む）。
 * 引用と字下げは残る
 */
export function proseLines(body: string): string[] {
  const prose: string[] = [];
  let open: Open = null;
  for (const line of body.replaceAll(CODE_SPAN, "`").split(/\r?\n/u)) {
    const read = readLine(line, open);
    if (read.text !== null) prose.push(read.text.trimEnd());
    open = read.open;
  }
  if (open?.kind === "comment") prose.push(open.before.trimEnd());
  return prose;
}
