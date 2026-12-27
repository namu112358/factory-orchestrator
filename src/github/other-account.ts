import { INSTALLATIONS_PER_PAGE, installedAccountsOf } from "./core/app-token.ts";
import { answerOf, appClient, appJwt, appOwner, type ReadTokenEnv } from "./read-token.ts";

const DEFAULT_GITHUB_API = "https://api.github.com";

async function installedAccounts(
  env: ReadTokenEnv,
  fetcher: typeof fetch,
): Promise<Set<string> | null> {
  const jwt = await appJwt(env);
  if (jwt === null) return null;
  // 行き先を変える答えに、JWT を付けたまま付いていかない
  const direct: typeof fetch = (input, init) => fetcher(input, { ...init, redirect: "manual" });
  const client = appClient({ api: env.GITHUB_API_URL || DEFAULT_GITHUB_API }, direct, jwt);
  const found = await answerOf(() =>
    client.request("GET /app/installations", { per_page: INSTALLATIONS_PER_PAGE }),
  );
  const accounts = installedAccountsOf(found.json);
  if (accounts === null)
    console.error(`App の入っているアカウントを読めませんでした（HTTP ${found.status}）`);
  return accounts;
}

/**
 * 台帳のうち、D1 を共有する別の Worker が受け持つリポジトリかを答える関数を作る。毎時の仕事の 1 回ごとに作る
 * （App を入れた後に、前の答えで飛ばし続けないように）。
 * 飛ばしてよいのは、読む手段が無いと言い切れるときだけ: 個人のトークンが無く、App の持ち主のアカウントでなく、App も入っていない。
 * 持ち主のアカウントのリポジトリは、App を外していても飛ばさない（読めないことを記録に残し、人が気付けるように）。
 * GitHub が答えないときは、どれも飛ばさない
 */
export function otherAccountCheck(
  env: ReadTokenEnv,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
): (repository: string) => Promise<boolean> {
  let installed: Promise<Set<string> | null> | undefined;
  return async (repository) => {
    const account = repository.split("/")[0]?.toLowerCase() ?? "";
    if (account === "" || env.GITHUB_READ_TOKEN) return false;
    const owner = await appOwner(env, fetcher);
    if (owner === null || owner.toLowerCase() === account) return false;
    installed ??= installedAccounts(env, fetcher);
    const accounts = await installed;
    if (accounts === null || accounts.has(account)) return false;
    // 記録（reconcile_runs）は残らないので、アカウントの名前を変えて台帳が古いままのときに、ログで気付けるようにする
    console.log("別の Worker が受け持つリポジトリなので、毎時の仕事を回しません", repository);
    return true;
  };
}
