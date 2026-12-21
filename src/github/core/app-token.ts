/**
 * GitHub App のインストールのトークンを作るための、形の決め方（署名する文・鍵の形・答えの読み方）。
 * 署名と通信は殻（src/github/read-token.ts）がする。
 */

/** GitHub は 10 分までしか受けない。時計のずれの分、始まりを 1 分戻し、終わりを 9 分後にする */
const JWT_BACKDATE_S = 60;
const JWT_LIFETIME_S = 9 * 60;

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64URL = `${BASE64.slice(0, 62)}-_`;

/** 詰め物（`=`）の無い base64url */
const base64url = (bytes: Uint8Array): string => {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] ?? 0) * 65_536 + (bytes[i + 1] ?? 0) * 256 + (bytes[i + 2] ?? 0);
    const digits = [n >> 18, (n >> 12) & 63, (n >> 6) & 63, n & 63];
    const keep = Math.min(bytes.length - i, 3) + 1;
    for (const d of digits.slice(0, keep)) out += BASE64URL[d];
  }
  return out;
};

/** base64（空白は先に除く）。使えない字があれば null */
const fromBase64 = (text: string): Uint8Array<ArrayBuffer> | null => {
  const body = text.replace(/(?<!=)=+$/u, "");
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const c of body) {
    const d = BASE64.indexOf(c);
    if (d === -1) return null;
    value = (value << 6) | d;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >> bits) & 0xff);
    }
  }
  return Uint8Array.from(out);
};

const encodeJson = (value: unknown): string =>
  base64url(new TextEncoder().encode(JSON.stringify(value)));

/** RS256 で署名する文（`<header>.<payload>`） */
export const jwtSigningInput = (appId: string, nowMs: number): string => {
  const now = Math.floor(nowMs / 1000);
  return `${encodeJson({ alg: "RS256", typ: "JWT" })}.${encodeJson({
    iat: now - JWT_BACKDATE_S,
    exp: now + JWT_LIFETIME_S,
    iss: appId,
  })}`;
};

export const jwtOf = (signingInput: string, signature: Uint8Array): string =>
  `${signingInput}.${base64url(signature)}`;

/** DER の長さ */
const derLength = (n: number): number[] => {
  if (n < 0x80) return [n];
  const bytes: number[] = [];
  for (let rest = n; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
  return [0x80 + bytes.length, ...bytes];
};

const der = (tag: number, body: readonly number[]): number[] => [
  tag,
  ...derLength(body.length),
  ...body,
];

/** rsaEncryption の AlgorithmIdentifier（OID 1.2.840.113549.1.1.1 と NULL） */
const RSA_ALGORITHM = [
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
];

/**
 * PEM の秘密鍵を、WebCrypto が読める PKCS#8 の DER にする。GitHub が渡す鍵は PKCS#1（`BEGIN RSA PRIVATE KEY`）で、
 * WebCrypto はそのままでは読めないので包む。環境変数で改行が `\n` の 2 字になった鍵も読む。読めなければ null
 */
export const pkcs8Of = (pem: string): Uint8Array<ArrayBuffer> | null => {
  const text = pem.replaceAll(String.raw`\n`, "\n");
  const match =
    /-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]+?)-----END (RSA )?PRIVATE KEY-----/u.exec(text);
  if (match === null || match[1] !== match[3]) return null;
  const raw = fromBase64((match[2] ?? "").replaceAll(/\s+/gu, ""));
  if (raw === null || raw.length === 0) return null;
  if (match[1] === undefined) return raw;
  return Uint8Array.from(der(0x30, [0x02, 0x01, 0x00, ...RSA_ALGORITHM, ...der(0x04, [...raw])]));
};

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** `GET /repos/{owner}/{repo}/installation` の答え */
export const installationIdOf = (json: unknown): number | null => {
  const id = isObject(json) ? json["id"] : undefined;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : null;
};

/** App のトークンを作る先のリポジトリの名前（owner/name）として読めるか */
export const isRepositoryName = (value: string | undefined): value is string =>
  /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(value ?? "");

/**
 * `POST /app/installations/{id}/access_tokens` の本文。App に入れた権限より狭く、1 つのリポジトリだけに効くトークンを頼む
 * （App に無い権限を頼むと、GitHub は 422 で断る）
 */
export type AccessTokenRequest = {
  repositories: string[];
  permissions: Record<string, "read" | "write">;
};

export const accessTokenRequest = (
  repository: string,
  permissions: Readonly<Record<string, "read" | "write">>,
): AccessTokenRequest => ({
  repositories: [repository.slice(repository.indexOf("/") + 1)],
  permissions: { ...permissions },
});

/** `POST /app/installations/{id}/access_tokens` の答え */
export const accessTokenOf = (json: unknown): { token: string; expiresAt: number } | null => {
  if (!isObject(json)) return null;
  const token = json["token"];
  const expires = json["expires_at"];
  if (typeof token !== "string" || token === "" || typeof expires !== "string") return null;
  const expiresAt = Date.parse(expires);
  return Number.isFinite(expiresAt) ? { token, expiresAt } : null;
};
