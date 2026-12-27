/**
 * Cloudflare Access の印（`Cf-Access-Jwt-Assertion`）の中身の確かめ（署名は殻の src/console/access.ts）。
 * Access の設定が抜けても、管理画面の API が丸見えにならないよう、Worker の側でも確かめる
 */

type Json = Record<string, unknown>;

/** 時計のずれの許し（秒） */
const SKEW_SECONDS = 60;

export type AccessConfig = { issuer: string; audience: string };

/** チームのドメイン（`https://<チーム>.cloudflareaccess.com`）と、アプリケーションの AUD。形が合わなければ null */
export function accessConfig(
  teamDomain: string | undefined,
  aud: string | undefined,
): AccessConfig | null {
  const audience = (aud ?? "").trim();
  const team = /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/u.exec((teamDomain ?? "").trim());
  return team === null || audience === "" ? null : { issuer: team[0], audience };
}

/** 署名の方式は RS256 だけ（`none` や共通鍵の方式を、印の言うままに受けない）。答えは鍵の ID */
export function accessKeyId(header: Json): string | null {
  const { alg, kid } = header;
  return alg === "RS256" && typeof kid === "string" && kid !== "" ? kid : null;
}

export type AccessIdentity = { sub: string };

const includesAudience = (aud: unknown, want: string): boolean =>
  Array.isArray(aud) ? aud.includes(want) : aud === want;

const isTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

type Refusal = "issuer" | "audience" | "expired" | "not-yet" | "subject";

/**
 * 署名を確かめた後の中身を確かめる。答えは、人（sub）か、断る理由。
 * sub の無い印（サービストークン）は、人でないので断る
 */
export function checkAccessClaims(
  payload: Json,
  config: AccessConfig,
  nowMs: number,
): AccessIdentity | { reason: Refusal } {
  const now = nowMs / 1000;
  const { iss, aud, exp, nbf, sub } = payload;
  const notYet = nbf !== undefined && !(isTime(nbf) && nbf <= now + SKEW_SECONDS);
  const failed: [boolean, Refusal][] = [
    [iss !== config.issuer, "issuer"],
    [!includesAudience(aud, config.audience), "audience"],
    [!(isTime(exp) && exp > now), "expired"],
    [notYet, "not-yet"],
    [typeof sub !== "string" || sub === "", "subject"],
  ];
  const reason = failed.find(([bad]) => bad)?.[1];
  return reason === undefined ? { sub: sub as string } : { reason };
}
