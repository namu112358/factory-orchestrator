import { payloadRepository } from "../github/core/github.ts";
import { appOwner, type ReadTokenEnv } from "../github/read-token.ts";
import { isAppDelivery, isForeign, ownerOf } from "./core/foreign-account.ts";

/**
 * リポジトリのうち、よそのアカウントのもの。環境変数のリポジトリの持ち主だけで決まれば、GitHub を呼ばない。
 * App の持ち主を読まないと決められず、読めなければ null。env には、台帳の行を重ねる前の Worker の環境変数を渡す
 * （重ねた後は GITHUB_REPOSITORY が行の名前になり、よその行も自分のものに見える）
 */
export async function foreignAmong(
  env: ReadTokenEnv,
  repositories: readonly string[],
  fetcher: typeof fetch,
): Promise<ReadonlySet<string> | null> {
  const own = ownerOf(env.GITHUB_REPOSITORY ?? "");
  const undecided = repositories.filter(
    (repository) => isForeign(repository, { env: own, app: null }) === null,
  );
  if (undecided.length === 0) return new Set();
  const app = await appOwner(env, fetcher);
  if (app === null) return null;
  return new Set(undecided.filter((repository) => isForeign(repository, { env: own, app })));
}

/**
 * App の Webhook で届いた、よそのアカウントのリポジトリの出来事なら、その答え。受けてよければ null。
 * リポジトリの Webhook は、秘密の値を知る人がそのリポジトリに置いたものなので、確かめない
 */
export async function rejectForeign(
  env: ReadTokenEnv,
  { delivery, payload }: { delivery: string; payload: unknown },
  fetcher: typeof fetch,
): Promise<Response | null> {
  const repository = isAppDelivery(payload) ? payloadRepository(payload) : null;
  if (repository === null) return null;
  const foreign = await foreignAmong(env, [repository], fetcher);
  if (foreign === null) {
    console.error("App の持ち主を読めないので、出来事を受けられません", delivery, repository);
    return Response.json({ error: "App の持ち主を読めませんでした" }, { status: 503 });
  }
  if (!foreign.has(repository)) return null;
  console.warn("よそのアカウントのリポジトリの出来事です", delivery, repository);
  return Response.json({ stored: false, unwatched: true });
}
