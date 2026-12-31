/**
 * App の出来事が、よそのアカウントのものかを決める（docs/design/repositories.md の「App のインストール」）。
 * 公開の App は、だれでも自分のアカウントに入れられるので、署名が合っても、この Worker のものとは限らない
 */

/** env: 環境変数のリポジトリ（`GITHUB_REPOSITORY`）の持ち主。無ければ空・app: App の持ち主。まだ読んでいない・読めなければ null */
type WorkerOwners = { env: string; app: string | null };

/** リポジトリ（`owner/name`）の持ち主（小文字） */
export const ownerOf = (repository: string): string =>
  repository.trim().split("/")[0]?.toLowerCase() ?? "";

/** どちらの持ち主にも当たらないときだけ、よそ。App の持ち主が分からないと決められなければ null */
export function isForeign(repository: string, owners: WorkerOwners): boolean | null {
  const account = ownerOf(repository);
  if (account !== "" && account === owners.env.toLowerCase()) return false;
  return owners.app === null ? null : account !== owners.app.toLowerCase();
}

/** App の Webhook で届いた出来事か。リポジトリの Webhook の本文には `installation` が無い */
export const isAppDelivery = (payload: unknown): boolean => {
  const installation =
    typeof payload === "object" && payload !== null && "installation" in payload
      ? payload.installation
      : null;
  return typeof installation === "object" && installation !== null;
};
