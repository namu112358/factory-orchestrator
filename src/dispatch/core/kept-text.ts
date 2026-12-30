/**
 * 判定の控えに残す文の選び方。秘密らしい名前が 1 つでもある文は、伏せずに、その文ごと残さない（名前と値の間の書き方は限りが無く、
 * 値だけを探して伏せると漏れる）。名前の無い文は、値の形で分かるものを伏せてから残す
 */

/** secret-name: 秘密らしい名前がある・no-code: 行かファイルが無い・unread: 読めなかった・too-many: 多すぎる */
export type DropReason = "secret-name" | "no-code" | "unread" | "too-many";

export type Kept = { text: string } | { dropped: DropReason };

/**
 * 秘密らしい名前。ほかの語の一部（monkey など）も当てる。残しすぎるより、残さないほうに倒す。
 * auth は、書き手（author）だけを外す
 */
const SECRET_NAMES: readonly RegExp[] = [
  /token/iu,
  /secret/iu,
  /passw/iu,
  /passphrase/iu,
  /passcode/iu,
  /pass[\W_]*[:=]/iu,
  /_pass/iu,
  /pass_/iu,
  /pwd/iu,
  /pw(?![a-z])/iu,
  /key/iu,
  /cred/iu,
  /auth(?!or(?!i[sz]))/iu,
  /bearer/iu,
  /cookie/iu,
  /session[\W_]*id/iu,
  /jwt/iu,
  /webhook/iu,
  /cert(?!ain)/iu,
  /signature/iu,
  /hmac/iu,
  /salt/iu,
  /nonce/iu,
  /connection[\W_]*string/iu,
  /(?:^|[\W_])(?:pat|pin|pem|pfx|otp|dsn|psk)(?:$|[\W_])/iu,
  /トークン/iu,
  /シークレット/iu,
  /パスワード/iu,
  /パス\s*[:=は]/iu,
  /暗号/iu,
  /パスフレーズ/iu,
  /パスコード/iu,
  /暗証/iu,
  /合言葉/iu,
  /秘密/iu,
  /鍵/iu,
  /キー(?!マ|ワード|ボード)/iu,
  /認証/iu,
  /認可/iu,
  /資格情報/iu,
  /証明書/iu,
  /クッキー/iu,
  /署名/iu,
];

/** 見えない文字で割った名前や値と、全角で書いた名前や値も見つける */
const plain = (text: string): string =>
  text.normalize("NFKC").replaceAll(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "");

export function hasSecretName(text: string): boolean {
  const read = plain(text);
  return SECRET_NAMES.some((name) => name.test(read));
}

/** 英数字と見えない字だけの並び。直す前と違えば、値の前の区切りも消えうる（全角の括弧などは、直しても区切りのまま） */
const joinable = (text: string): string =>
  text.replaceAll(/[^A-Za-z0-9\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "");

const HIDDEN = "***";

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

/** 区切りの記号を含めて続く、長い字の並び。値を記号で短く切らせないため、パスや URL も 1 つの並びとして見る */
const LONG_RUN = /[\w+/=.~%-]{20,}/gu;

/** 長い並びのうち、乱数と見るもの（数がある・大文字と小文字の混ざる 32 字以上）。数の入った長いパスも伏せるが、場所は別の列に残る */
const RANDOM_RUN = /\d|^(?=.*[a-z])(?=.*[A-Z]).{32}/u;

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

/** secrets: 環境の秘密の値。伏せるものが無ければ、元の文字のまま返す（全角の記号まで替わると、GitHub の文と突き合わせにくい） */
function redacted(text: string, secrets: readonly string[]): string {
  const shaped = masked(text, secrets);
  const safe = plain(shaped).replaceAll(LONG_RUN, (run) => (RANDOM_RUN.test(run) ? HIDDEN : run));
  return safe === plain(shaped) ? shaped : safe;
}

const CUT = "…（以下略）";

/** 名前を探すのも伏せるのも、切る前の文でする（切った先にある名前と、切れ目にかかった値を見落とさない） */
export function keepText(text: string, secrets: readonly string[], limit: number): Kept {
  if (hasSecretName(text)) return { dropped: "secret-name" };
  const safe = redacted(text, secrets);
  return { text: safe.length > limit ? `${safe.slice(0, limit)}${CUT}` : safe };
}

/** これより短い値を伏せると、ふつうの語まで消える */
const MIN_SECRET_CHARS = 8;

/** 環境の値のうち、伏せるもの。JSON や PEM の値は、中の 1 つずつも、空白の入った値は丸ごとも伏せる。named: 秘密だと決まっている名前 */
export function secretValues(
  env: Readonly<Record<string, unknown>>,
  named: ReadonlySet<string>,
): string[] {
  const values = Object.entries(env).flatMap(([name, value]) =>
    typeof value === "string" && (named.has(name) || hasSecretName(name))
      ? [value, ...value.split(/[\s"',]+/u), ...value.split(/["']/u)]
      : [],
  );
  return [...new Set(values)].filter((value) => value.length >= MIN_SECRET_CHARS);
}
