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
