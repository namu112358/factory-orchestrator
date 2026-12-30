/** 文の中の、環境の秘密の値と、値の形で分かるトークンの伏せ方 */

/** 見えない文字で割った名前や値と、全角で書いた名前や値も見つける */
export const plain = (text: string): string =>
  text.normalize("NFKC").replaceAll(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "");

export const HIDDEN = "***";

/** 短くても、頭の形で分かるトークンと、URL に入れた利用者名・合言葉。名前の無い所に書かれることがある。語の途中でも当てる */
const KNOWN_SHAPES: readonly RegExp[] = [
  /(?:glpat|xox[a-z]|xapp|shpat|xaat|dop_v1|pypi)[-_][\w.-]{6,}/giu,
  /(?:AKIA|ASIA)[A-Z0-9]{8,}/gu,
  /AIza[\w-]{10,}/gu,
  /https?:\/\/hooks\.[^\s"'<>)]+/giu,
  /(?<=:\/\/)[^\s/@"'<>]+(?=@)/gu,
];

/** 頭の形が、ふつうの語（risk-・right-・pnpm-・surveyJson など）の途中にもあるもの。語の頭だけで当てる */
const WORD_LIKE_SHAPES: readonly RegExp[] = [
  /(?<![a-z0-9])(?:gh[a-z]|npm|sk|rk|pk|hf|xai)[-_][\w.-]{6,}/giu,
  /(?<![A-Za-z0-9])eyJ[\w-]+(?:\.[\w-]*)*/gu,
];

/** 値の前の区切りが消えうる所（nearMark）では、語の途中でも当てる */
const JOINED_SHAPES: readonly RegExp[] = [
  /(?:gh[a-z]|npm|sk|rk|pk|hf|xai)[-_][\w.-]{6,}/giu,
  /eyJ[\w-]+(?:\.[\w-]*)*/gu,
];

const CHANGED = "c";
const JOINED = "j";

/**
 * marks: text と同じ長さで、1 字ずつの印。CHANGED: 直してできた英数字・JOINED: すぐ前の見えない字が消えた・空白: 元のまま。
 * 全角の括弧などは、直しても区切りのままなので、印を付けない
 */
type Read = { text: string; marks: string };

/** ASCII だけの並び・後ろに結び付く字（濁点など）のある 1 字・ほかの字の並び。分けて直しても、全部を直したものと同じになる単位 */
const PARTS = /(?:\p{ASCII}(?!\p{M}))+|\p{ASCII}\p{M}+|\P{ASCII}+/gu;

const changedIn = (read: string): string =>
  read.replaceAll(/[^A-Za-z0-9]+/gu, (run) => " ".repeat(run.length)).replaceAll(/\S/gu, CHANGED);

function readOf(given: string): Read {
  let text = "";
  let marks = "";
  let joined = false;
  for (const [part] of given.matchAll(PARTS)) {
    const read = plain(part);
    const changed = read === part ? " ".repeat(read.length) : changedIn(read);
    marks += joined && changed.startsWith(" ") ? `${JOINED}${changed.slice(1)}` : changed;
    text += read;
    joined = read === "";
  }
  // 単位の分け方に漏れがあれば、全部を替わった字として扱う（伏せすぎる側に倒す）
  const whole = plain(given);
  return text === whole ? { text, marks } : { text: whole, marks: CHANGED.repeat(whole.length) };
}

/** at から end までの値の中か、すぐ前で、字が替わったか */
const nearMark = (marks: string, at: number, end: number): boolean =>
  marks[at - 1] === CHANGED || marks.slice(at, end).trim() !== "";

/** 見つけた所を伏せ、残りの字の印を保つ */
function hide(read: Read, shape: string | RegExp, near = false): Read {
  let marks = "";
  let from = 0;
  const text = read.text.replaceAll(shape, (run: string, at: number) => {
    const end = at + run.length;
    if (near && !nearMark(read.marks, at, end)) return run;
    marks += read.marks.slice(from, at) + " ".repeat(HIDDEN.length);
    from = end;
    return HIDDEN;
  });
  return { text, marks: marks + read.marks.slice(from) };
}

/** 環境の秘密の値と、知っている形のトークンだけを伏せる。長い並びまで伏せると、数の入ったファイルの名前も消えて、指示が読めなくなる */
export function masked(text: string, secrets: readonly string[]): string {
  const read = readOf(text);
  // 長いものから伏せる。ほかの値の頭と同じ値を先に伏せると、残りが見える
  const own = secrets.map(plain).toSorted((a, b) => b.length - a.length);
  const known = [...own, ...KNOWN_SHAPES].reduce<Read>((r, shape) => hide(r, shape), read);
  // 語の頭だけで先に伏せると、つながった値が途中で切れて、短い残りが見える
  const joined = JOINED_SHAPES.reduce((r, shape) => hide(r, shape, true), known);
  const safe = WORD_LIKE_SHAPES.reduce((r, shape) => hide(r, shape), joined);
  return safe.text === read.text ? text : safe.text;
}
