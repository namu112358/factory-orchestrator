import {
  type AccessConfig,
  type AccessIdentity,
  accessKeyId,
  checkAccessClaims,
} from "./core/access.ts";

/**
 * Cloudflare Access の印の署名を、チームの公開鍵（`/cdn-cgi/access/certs`）で確かめる。
 * 公開鍵は Access が入れ替えるので、覚えるのは 1 時間まで。知らない鍵の ID が来たら、1 度だけ取り直す
 */
const KEYS_TTL_MS = 60 * 60 * 1000;
const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

type Keys = { issuer: string; at: number; byId: Map<string, CryptoKey> };
let cached: Keys | null = null;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type Parts = { kid: string; signed: string; signature: string; payload: Record<string, unknown> };

function decodeJson(part: string): Record<string, unknown> | null {
  try {
    const bytes = Uint8Array.fromBase64(part, { alphabet: "base64url" });
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function splitToken(token: string): Parts | null {
  const [head = "", body = "", signature = "", ...rest] = token.split(".");
  if (rest.length > 0 || signature === "") return null;
  const header = decodeJson(head);
  const payload = decodeJson(body);
  const kid = header === null ? null : accessKeyId(header);
  if (kid === null || payload === null) return null;
  return { kid, signed: `${head}.${body}`, signature, payload };
}

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

async function importKey(jwk: unknown): Promise<[string, CryptoKey] | null> {
  if (!isRecord(jwk) || jwk["kty"] !== "RSA") return null;
  const [kid, n, e] = [text(jwk["kid"]), text(jwk["n"]), text(jwk["e"])];
  if (kid === null || n === null || e === null) return null;
  try {
    const key = await crypto.subtle.importKey("jwk", { kty: "RSA", n, e }, RS256, false, [
      "verify",
    ]);
    return [kid, key];
  } catch {
    return null;
  }
}

async function fetchKeys(issuer: string, fetcher: typeof fetch, now: number): Promise<Keys> {
  const byId = new Map<string, CryptoKey>();
  try {
    const response = await fetcher(`${issuer}/cdn-cgi/access/certs`, {
      signal: AbortSignal.timeout(5000),
      redirect: "manual",
    });
    const body: unknown = response.ok ? await response.json() : null;
    const keys = isRecord(body) && Array.isArray(body["keys"]) ? body["keys"] : [];
    for (const jwk of keys) {
      const read = await importKey(jwk);
      if (read !== null) byId.set(...read);
    }
  } catch (error) {
    console.error("Access の公開鍵を取れませんでした", error);
  }
  return { issuer, at: now, byId };
}

async function keyOf(
  kid: string,
  issuer: string,
  fetcher: typeof fetch,
  now: number,
): Promise<CryptoKey | null> {
  const fresh = cached !== null && cached.issuer === issuer && now - cached.at < KEYS_TTL_MS;
  const known = fresh ? cached?.byId.get(kid) : undefined;
  if (known !== undefined) return known;
  cached = await fetchKeys(issuer, fetcher, now);
  return cached.byId.get(kid) ?? null;
}

export const forgetAccessKeys = (): void => {
  cached = null;
};

async function signedBy(parts: Parts, key: CryptoKey): Promise<boolean> {
  try {
    const signature = Uint8Array.fromBase64(parts.signature, { alphabet: "base64url" });
    return await crypto.subtle.verify(
      RS256,
      key,
      signature,
      new TextEncoder().encode(parts.signed),
    );
  } catch {
    return false;
  }
}

/** 印が無い・署名が合わない・中身が合わなければ null（理由は記録に出す。印そのものは出さない） */
export async function verifyAccess(
  request: Request,
  config: AccessConfig,
  fetcher: typeof fetch,
  now: number,
): Promise<AccessIdentity | null> {
  const parts = splitToken(request.headers.get("cf-access-jwt-assertion") ?? "");
  const key = parts === null ? null : await keyOf(parts.kid, config.issuer, fetcher, now);
  if (parts === null || key === null || !(await signedBy(parts, key))) return null;
  const checked = checkAccessClaims(parts.payload, config, now);
  if ("reason" in checked) {
    console.warn("Access の印の中身が合いません", checked.reason);
    return null;
  }
  return checked;
}
