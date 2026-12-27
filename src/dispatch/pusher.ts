import { githubClient } from "../github/client.ts";
import { answerOf, readToken, type ReadTokenEnv } from "../github/read-token.ts";
import { lastPusher } from "./core/pull-people.ts";
import type { Deps } from "./deps.ts";

/** トークンを作るところからの上限。セッションが答えを待っているので、担当者のために PR を遅らせすぎない */
const LIMIT_MS = 5000;
/** 続けて bot が push していても、人の push が入る件数 */
const ROWS = 30;

type Found = { pusher: string | null; why: string };

async function find(env: ReadTokenEnv, deps: Deps, head: string): Promise<Found> {
  const token = await readToken(env, deps.fetch, deps.now());
  if (token === undefined) return { pusher: null, why: "GitHub を読むトークンがありません" };
  const [owner = "", repo = ""] = (env.GITHUB_REPOSITORY ?? "").split("/");
  const client = githubClient({
    token,
    fetcher: deps.fetch,
    userAgent: "routines-metrics",
    baseUrl: env.GITHUB_API_URL,
    timeoutMs: LIMIT_MS,
  });
  const read = await answerOf(() =>
    client.request("GET /repos/{owner}/{repo}/activity", {
      owner,
      repo,
      ref: `refs/heads/${head}`,
      per_page: ROWS,
    }),
  );
  return { pusher: lastPusher(read.json), why: `HTTP ${read.status}` };
}

const giveUp = async (): Promise<Found> => {
  await scheduler.wait(LIMIT_MS);
  return { pusher: null, why: "時間切れ" };
};

/** そのブランチに最後に push した人（分からなければ null。担当者が空くだけなので、PR は作らせる） */
export async function pusherOf(
  env: ReadTokenEnv,
  deps: Deps,
  head: string,
): Promise<string | null> {
  const { pusher, why } = await Promise.race([find(env, deps, head), giveUp()]);
  if (pusher === null) console.error("PR に push した人が分かりませんでした", { why });
  return pusher;
}
