/**
 * GitHub App のインストールのトークンを作るための、形の決め方（署名する文・鍵の形・答えの読み方）。
 * 署名と通信は殻（src/github/read-token.ts）がする。
 */

/** GitHub は 10 分までしか受けない。時計のずれの分、始まりを 1 分戻し、終わりを 9 分後にする */
const JWT_BACKDATE_S = 60;
const JWT_LIFETIME_S = 9 * 60;

/** 詰め物（`=`）の無い base64url */
const base64url = (bytes: Uint8Array): string =>
  bytes.toBase64({ alphabet: "base64url", omitPadding: true });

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
  let raw: Uint8Array<ArrayBuffer>;
  try {
    // 空白（改行）は fromBase64 が読み飛ばす
    raw = Uint8Array.fromBase64(match[2] ?? "");
  } catch {
    return null;
  }
  if (raw.length === 0) return null;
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

/** `GET /app` の答えから、App の持ち主（個人・組織）のログイン名を読む */
export const appOwnerOf = (json: unknown): string | null => {
  const owner = isObject(json) ? json["owner"] : undefined;
  const login = isObject(owner) ? owner["login"] : undefined;
  return typeof login === "string" && login !== "" ? login : null;
};

const field = (value: unknown, name: string): unknown =>
  isObject(value) ? value[name] : undefined;

const installedOn = (item: unknown, account: string): boolean => {
  const login = field(field(item, "account"), "login");
  return typeof login === "string" && login.toLowerCase() === account.toLowerCase();
};

/**
 * `GET /app/installations` の答えから、そのアカウントのインストールの permissions を読む。
 * 入っていない・読めなければ null
 */
export const installationPermissionsOf = (
  json: unknown,
  account: string,
): Record<string, unknown> | null => {
  const list: unknown[] = Array.isArray(json) ? json : [];
  const permissions = field(
    list.find((item) => installedOn(item, account)),
    "permissions",
  );
  return isObject(permissions) ? permissions : null;
};

/** `GET /app/installations` の 1 ページの件数（この数だけ返ったら、続きがあるかもしれない） */
export const INSTALLATIONS_PER_PAGE = 100;

/**
 * `GET /app/installations` の答えから、App の入っているアカウント（小文字）を読む。
 * 1 つでも読めない・続きがあるかもしれないときは null（「入っていない」と言い切れない）
 */
export function installedAccountsOf(json: unknown): Set<string> | null {
  if (!Array.isArray(json) || json.length >= INSTALLATIONS_PER_PAGE) return null;
  const logins = json.map((item) => field(field(item, "account"), "login"));
  if (!logins.every((login) => typeof login === "string")) return null;
  return new Set(logins.map((login) => login.toLowerCase()));
}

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

/** 見直し・突き合わせ・書き手の権限の確かめ・Webhook の配達の数えが読むもの */
const READ_PERMISSION_NAMES = [
  "checks",
  "contents",
  "issues",
  "metadata",
  "pull_requests",
  "repository_hooks",
] as const;

/**
 * 読むトークンに頼む権限。App に書き込みの権限を入れても、読むトークンは読むだけにする。
 * `GET /repos/{owner}/{repo}/installation` の答えの permissions にあるものだけを頼む（無い権限を頼むと 422 で断られる）。
 * permissions を読めなければ undefined（絞らずに作る）
 */
export const readTokenRequest = (
  repository: string,
  installation: unknown,
): AccessTokenRequest | undefined => {
  const granted = isObject(installation) ? installation["permissions"] : undefined;
  if (!isObject(granted)) return undefined;
  const names = READ_PERMISSION_NAMES.filter((name) => typeof granted[name] === "string");
  if (names.length === 0) return undefined;
  return accessTokenRequest(repository, Object.fromEntries(names.map((name) => [name, "read"])));
};

/** `POST /app/installations/{id}/access_tokens` の答え */
export const accessTokenOf = (json: unknown): { token: string; expiresAt: number } | null => {
  if (!isObject(json)) return null;
  const token = json["token"];
  const expires = json["expires_at"];
  if (typeof token !== "string" || token === "" || typeof expires !== "string") return null;
  const expiresAt = Date.parse(expires);
  return Number.isFinite(expiresAt) ? { token, expiresAt } : null;
};
