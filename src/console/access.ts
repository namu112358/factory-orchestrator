import { createRemoteJWKSet, customFetch, errors, jwtVerify } from "jose";

import { type AccessConfig, type AccessIdentity, checkAccessClaims } from "./core/access.ts";

/**
 * Cloudflare Access の印を、チームの公開鍵（`/cdn-cgi/access/certs`）で確かめる。Access の設定が抜けても、管理画面の API が
 * 丸見えにならないよう、Worker の側でも確かめる。
 * Workers の `ctx.access` は使えない（静的なファイルを持つ Worker には渡らない）ので、印を自分で確かめる
 */
const KEYS_TTL_MS = 60 * 60 * 1000;
/** 時計のずれの許し（秒） */
const SKEW_SECONDS = 60;
const REFUSED = "Access の印を確かめられませんでした";

type Keys = { issuer: string; resolve: ReturnType<typeof createRemoteJWKSet> };
let cached: Keys | null = null;

export const forgetAccessKeys = (): void => {
  cached = null;
};

const loudly =
  (fetcher: typeof fetch): typeof fetch =>
  async (url, init) => {
    try {
      const response = await fetcher(url, init);
      if (!response.ok) console.error("Access の公開鍵を取れませんでした", response.status);
      return response;
    } catch (error) {
      console.error("Access の公開鍵を取れませんでした", error);
      throw error;
    }
  };

function keysOf(issuer: string, fetcher: typeof fetch): Keys["resolve"] {
  if (cached?.issuer !== issuer) {
    const resolve = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`), {
      cacheMaxAge: KEYS_TTL_MS,
      // 既定の 30 秒の休みがあると、鍵を取った直後に Access が鍵を入れ替えたとき、新しい鍵の印を断る
      cooldownDuration: 0,
      [customFetch]: loudly(fetcher),
    });
    cached = { issuer, resolve };
  }
  return cached.resolve;
}

/** jose の誤りは印の中身（メールアドレスなど）を持つので、名前だけを出す */
const reasonOf = (error: unknown): string => {
  if (error instanceof errors.JWTClaimValidationFailed) return `${error.code} ${error.claim}`;
  if (error instanceof errors.JOSEError) return error.code;
  return error instanceof Error ? error.name : "unknown";
};

/** 印が無い・署名が合わない・中身が合わなければ null */
export async function verifyAccess(
  request: Request,
  config: AccessConfig,
  fetcher: typeof fetch,
  now: number,
): Promise<AccessIdentity | null> {
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) return null;
  try {
    const { payload, protectedHeader } = await jwtVerify(token, keysOf(config.issuer, fetcher), {
      algorithms: ["RS256"],
      issuer: config.issuer,
      audience: config.audience,
      requiredClaims: ["exp", "sub"],
      clockTolerance: SKEW_SECONDS,
      currentDate: new Date(now),
    });
    const { exp, sub } = payload;
    const checked = checkAccessClaims({ kid: protectedHeader.kid, exp, sub }, now);
    if (!("reason" in checked)) return checked;
    console.warn(REFUSED, checked.reason);
    return null;
  } catch (error) {
    console.warn(REFUSED, reasonOf(error));
    return null;
  }
}
