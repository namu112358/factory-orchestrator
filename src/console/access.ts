import { createRemoteJWKSet, customFetch, errors, jwtVerify } from "jose";

import { type AccessConfig } from "./core/access.ts";

/**
 * Cloudflare Access の印を、チームの公開鍵（`/cdn-cgi/access/certs`）で確かめる。Access の設定が抜けても、管理画面の API が
 * 丸見えにならないよう、Worker の側でも確かめる。
 * Workers の `ctx.access` は使えない（静的なファイルを持つ Worker には渡らない）ので、印を自分で確かめる
 */
const KEYS_TTL_MS = 60 * 60 * 1000;
/** 時計のずれの許し（秒） */
const SKEW_SECONDS = 60;

type Keys = { issuer: string; resolve: ReturnType<typeof createRemoteJWKSet> };
let cached: Keys | null = null;

export const forgetAccessKeys = (): void => {
  cached = null;
};

function keysOf(issuer: string, fetcher: typeof fetch): Keys["resolve"] {
  if (cached?.issuer !== issuer) {
    const resolve = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`), {
      cacheMaxAge: KEYS_TTL_MS,
      [customFetch]: (url, init) => fetcher(url, init),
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

type AccessIdentity = { sub: string };

/** 印が無い・署名が合わない・中身が合わなければ null */
export async function verifyAccess(
  request: Request,
  config: AccessConfig,
  fetcher: typeof fetch,
  now: number,
): Promise<AccessIdentity | null> {
  const token = request.headers.get("cf-access-jwt-assertion");
  if (token === null) return null;
  try {
    const { payload } = await jwtVerify(token, keysOf(config.issuer, fetcher), {
      algorithms: ["RS256"],
      issuer: config.issuer,
      audience: config.audience,
      requiredClaims: ["exp", "sub"],
      clockTolerance: SKEW_SECONDS,
      currentDate: new Date(now),
    });
    const { exp = 0, sub = "" } = payload;
    // ずれの許しは、始まり（nbf）だけに効かせる。sub の空の印（サービストークン）は、人でないので断る
    return exp * 1000 > now && sub !== "" ? { sub } : null;
  } catch (error) {
    console.warn("Access の印を確かめられませんでした", reasonOf(error));
    return null;
  }
}
