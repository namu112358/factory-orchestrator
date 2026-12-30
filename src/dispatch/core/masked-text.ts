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

/** 値の前の区切りが消えうる文（joinable）では、語の途中でも当てる */
const JOINED_SHAPES: readonly RegExp[] = [
  /(?:gh[a-z]|npm|sk|rk|pk|hf|xai)[-_][\w.-]{6,}/giu,
  /eyJ[\w-]+(?:\.[\w-]*)*/gu,
];

/** 環境の秘密の値と、知っている形のトークンだけを伏せる。長い並びまで伏せると、数の入ったファイルの名前も消えて、指示が読めなくなる */
export function masked(text: string, secrets: readonly string[]): string {
  const read = plain(text);
  const shapes = [
    ...KNOWN_SHAPES,
    ...(joinable(read) === joinable(text) ? WORD_LIKE_SHAPES : JOINED_SHAPES),
  ];
  // 長いものから伏せる。ほかの値の頭と同じ値を先に伏せると、残りが見える
  const own = secrets
    .map(plain)
    .toSorted((a, b) => b.length - a.length)
    .reduce((t, value) => t.replaceAll(value, HIDDEN), read);
  const safe = shapes.reduce((t, shape) => t.replaceAll(shape, HIDDEN), own);
  return safe === read ? text : safe;
}
