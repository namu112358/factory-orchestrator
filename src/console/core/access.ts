/** Cloudflare Access の印（`Cf-Access-Jwt-Assertion`）を確かめる設定（確かめるのは殻の src/console/access.ts） */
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

export type AccessIdentity = { sub: string };

/** 署名と条件の合った印に、重ねて求めること。断るなら理由 */
export function checkAccessClaims(
  { kid, exp, sub }: { kid: unknown; exp: number | undefined; sub: unknown },
  now: number,
): AccessIdentity | { reason: "kid" | "expired" | "subject" } {
  // 公開鍵が 1 本だけだと、jose は鍵の ID の無い印も受ける
  if (typeof kid !== "string" || kid === "") return { reason: "kid" };
  // ずれの許しは、始まり（nbf）だけに効かせる
  if (exp === undefined || exp * 1000 <= now) return { reason: "expired" };
  // sub の空の印（サービストークン）は、人でない
  return typeof sub === "string" && sub !== "" ? { sub } : { reason: "subject" };
}
