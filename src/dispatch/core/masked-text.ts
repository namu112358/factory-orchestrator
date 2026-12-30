/** 文の中の、環境の秘密の値と、値の形で分かるトークンの伏せ方 */

/** 見えない文字で割った名前や値と、全角で書いた名前や値も見つける */
export const plain = (text: string): string =>
  text.normalize("NFKC").replaceAll(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "");

/** 英数字と見えない字だけの並び。直す前と違えば、値の前の区切りも消えうる（全角の括弧などは、直しても区切りのまま） */
const joinable = (text: string): string =>
  text.replaceAll(/[^A-Za-z0-9\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "");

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

/** 値の前の区切りが消えうる文（joinable）で、値の字の並び（RUN）の途中でも当てる頭の形。ふつうの語（ORDINARY）は残す */
const HEADS =
  /(?:[Gg][Hh][A-Za-z]|[Nn][Pp][Mm]|[SsRrPp][Kk]|[Hh][Ff]|[Xx][Aa][Ii])(?=[-_][\w.-]{6})|eyJ(?=[\w-])/gu;
const RUN = /[\w.-]+/gu;

/** 長い並びのうち、乱数と見るもの（数がある・大文字と小文字の混ざる 32 字以上）。数の入った長いパスも当たる */
export const RANDOM_RUN = /\d|^(?=.*[a-z])(?=.*[A-Z]).{32}/u;
const LONG_CHARS = 20;

const CHANGED = "c";
const JOINED = "j";

/**
 * marks: text と同じ長さで、1 字ずつの印。CHANGED: 直してできた英数字・JOINED: すぐ前の見えない字が消えた・空白: 元のまま。
 * 全角の括弧などは、直しても区切りのままなので、印を付けない
 */
type Read = { text: string; marks: string };

/** ASCII だけの並び・後ろに結び付く字（濁点など）のある 1 字・ほかの字の並び。分けて直しても、全部を直したものと同じになる単位 */
const PARTS = /(?:\p{ASCII}(?!\p{M}))+|\p{ASCII}\p{M}+|\P{ASCII}+/gu;

const marksOf = (read: string, changed: boolean): string =>
  read
    .replaceAll(changed ? /[^A-Za-z0-9]+/gu : /.+/gsu, (run) => " ".repeat(run.length))
    .replaceAll(/\S/gu, CHANGED);

function readOf(given: string): Read {
  let text = "";
  let marks = "";
  let joined = false;
  for (const [part] of given.matchAll(PARTS)) {
    const read = plain(part);
    const changed = marksOf(read, read !== part);
    marks += joined && changed.startsWith(" ") ? `${JOINED}${changed.slice(1)}` : changed;
    text += read;
    joined = read === "";
  }
  // 単位の分け方に漏れがあれば、全部を替わった字として扱う（伏せすぎる側に倒す）
  const whole = plain(given);
  return text === whole ? { text, marks } : { text: whole, marks: CHANGED.repeat(whole.length) };
}

/** 並びの at から後ろか、at のすぐ前で、字が替わったか */
const nearMark = ({ marks }: Read, at: number): boolean =>
  marks[at - 1] === CHANGED || marks.slice(at).trim() !== "";

/** 並びの at から後ろが、長い乱数か */
const longRandom = ({ text }: Read, at: number): boolean =>
  text.length - at >= LONG_CHARS && RANDOM_RUN.test(text.slice(at));

/**
 * 頭の形で終わる、ふつうの語。後ろの字の並びで見分けると、小文字だけの値などが漏れるので、語のほうを決めておく。無い語は伏せる側に倒す。
 * ght・surveyJ などは、値の頭に使われない形か、値の前に付かない語だけを入れる
 */
const ORDINARY =
  /(?<![a-z])(?:(?:sub|multi)?task|risk|disk|desk|(?:bit|un)?mask|[a-z]{1,12}ght|pnpm|(?:net|frame)?work|(?:bench|book|water)?mark|fork|dark|(?:survey|journey|money)J)$/iu;
const MAX_WORD = 24;

/** 見つけた所を伏せ、残りの字の印を保つ */
function hide(read: Read, shape: string | RegExp): Read {
  let marks = "";
  let from = 0;
  const text = read.text.replaceAll(shape, (run: string, at: number) => {
    marks += read.marks.slice(from, at) + " ".repeat(HIDDEN.length);
    from = at + run.length;
    return HIDDEN;
  });
  return { text, marks: marks + read.marks.slice(from) };
}

/**
 * 並びの中の、伏せ始める所。無ければ並びの終わり。字の替わりと長い乱数は、最初の頭より後ろに無ければ、その後の頭より後ろにも無いので、
 * 1 回だけ見る（頭ごとに見ると、長い並びで時間が 2 乗に増える）
 */
function hiddenAt(run: Read): number {
  const heads = [...run.text.matchAll(HEADS)];
  const first = heads[0]?.index ?? run.text.length;
  if (nearMark(run, first) || longRandom(run, first)) return first;
  const value = heads.find(
    ({ 0: head, index }) =>
      !ORDINARY.test(run.text.slice(Math.max(0, index - MAX_WORD), index + head.length)),
  );
  return value?.index ?? run.text.length;
}

/** 語の途中でも当てる形を、並びの終わりまで伏せる。ふつうの語に直に続く値も伏せる */
const hideJoined = ({ text, marks }: Read): string =>
  text.replaceAll(RUN, (run, start: number) => {
    const at = hiddenAt({ text: run, marks: marks.slice(start, start + run.length) });
    return at === run.length ? run : run.slice(0, at) + HIDDEN;
  });

/** 環境の秘密の値と、知っている形のトークンだけを伏せる。長い並びまで伏せると、数の入ったファイルの名前も消えて、指示が読めなくなる */
export function masked(text: string, secrets: readonly string[]): string {
  const read = readOf(text);
  // 長いものから伏せる。ほかの値の頭と同じ値を先に伏せると、残りが見える
  const own = secrets.map(plain).toSorted((a, b) => b.length - a.length);
  const known = [...own, ...KNOWN_SHAPES].reduce<Read>((r, shape) => hide(r, shape), read);
  // 語の頭だけで先に伏せると、つながった値が途中で切れて、短い残りが見える
  const joined = joinable(read.text) === joinable(text) ? known.text : hideJoined(known);
  const safe = WORD_LIKE_SHAPES.reduce((r, shape) => r.replaceAll(shape, HIDDEN), joined);
  return safe === read.text ? text : safe;
}
