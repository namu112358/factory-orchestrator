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
const SECRET_NAMES = [
  "token",
  "secret",
  "passw",
  "passphrase",
  "passcode",
  String.raw`pass[\W_]*[:=]`,
  "_pass",
  "pass_",
  "pwd",
  "pw(?![a-z])",
  "key",
  "cred",
  "auth(?!or(?!i[sz]))",
  "bearer",
  "cookie",
  String.raw`session[\W_]*id`,
  "jwt",
  "webhook",
  "cert(?!ain)",
  "signature",
  "hmac",
  "salt",
  "nonce",
  String.raw`connection[\W_]*string`,
  String.raw`(?:^|[\W_])(?:pat|pin|pem|pfx|otp|dsn|psk)(?:$|[\W_])`,
  "トークン",
  "シークレット",
  "パスワード",
  String.raw`パス\s*[:=は]`,
  "暗号",
  "パスフレーズ",
  "パスコード",
  "暗証",
  "合言葉",
  "秘密",
  "鍵",
  "キー(?!マ|ワード|ボード)",
  "認証",
  "認可",
  "資格情報",
  "証明書",
  "クッキー",
  "署名",
];
const SECRET_NAME = new RegExp(SECRET_NAMES.join("|"), "iu");

/** 見えない文字で割った名前と、全角で書いた名前も見つける */
const plain = (text: string): string => text.normalize("NFKC").replaceAll(/\p{Cf}/gu, "");

export const hasSecretName = (text: string): boolean => SECRET_NAME.test(plain(text));

const HIDDEN = "***";

/** 短くても、頭の形で分かるトークンと、URL に入れた利用者名・合言葉。名前の無い所に書かれることがある */
const KNOWN_SHAPES: readonly RegExp[] = [
  /\b(?:gh[a-z]|glpat|xox[a-z]|xapp|sk|rk|pk|npm|hf|shpat|xai|xaat|dop_v1|pypi)[-_][\w.-]{6,}/giu,
  /\b(?:AKIA|ASIA)[A-Z0-9]{8,}/gu,
  /\bAIza[\w-]{10,}/gu,
  /\beyJ[\w-]+(?:\.[\w-]*)*/gu,
  /https?:\/\/hooks\.[^\s"'<>)]+/giu,
  /(?<=:\/\/)[^\s/@"'<>]+(?=@)/gu,
];

/** 区切りの記号を含めて続く、長い字の並び。値を記号で短く切らせないため、パスや URL も 1 つの並びとして見る */
const LONG_RUN = /[\w+/=.~%-]{20,}/gu;
const LONG_LETTERS = 32;

/** 大文字と小文字の混ざる長い並び */
const isMixed = (run: string): boolean =>
  run.length >= LONG_LETTERS && /[a-z]/u.test(run) && /[A-Z]/u.test(run);

/** 数の入った長いパスも伏せるが、場所は別の列に残る */
const isRandom = (run: string): boolean => /\d/u.test(run) || isMixed(run);

/** secrets: 環境の秘密の値 */
function redacted(text: string, secrets: readonly string[]): string {
  // 長いものから伏せる。ほかの値の頭と同じ値を先に伏せると、残りが見える
  const own = secrets
    .toSorted((a, b) => b.length - a.length)
    .reduce((t, value) => t.replaceAll(value, HIDDEN), text);
  const shaped = KNOWN_SHAPES.reduce((t, shape) => t.replaceAll(shape, HIDDEN), own);
  return shaped.replaceAll(LONG_RUN, (run) => (isRandom(run) ? HIDDEN : run));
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

/** 環境の値のうち、伏せるもの。JSON や PEM の値は、中の 1 つずつも伏せる。named: 秘密だと決まっている名前 */
export function secretValues(
  env: Readonly<Record<string, unknown>>,
  named: ReadonlySet<string>,
): string[] {
  const values = Object.entries(env).flatMap(([name, value]) =>
    typeof value === "string" && (named.has(name) || hasSecretName(name))
      ? [value, ...value.split(/[\s"',]+/u)]
      : [],
  );
  return [...new Set(values)].filter((value) => value.length >= MIN_SECRET_CHARS);
}
