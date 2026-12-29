import { type GithubClient, githubClient } from "../github/client.ts";
import { closingIssues } from "../github/core/linked.ts";
import { answerOf, readToken, type ReadTokenEnv } from "../github/read-token.ts";
import { firstAssignee, lastPusher } from "./core/pull-people.ts";
import type { Deps } from "./deps.ts";

/** トークンを作るところからの上限。セッションが答えを待っているので、担当者のために PR を遅らせすぎない */
const LIMIT_MS = 5000;
/** 続けて bot が push していても、人の push が入る件数 */
export const ROWS = 30;

/** 本文が閉じる Issue のうち、担当者を見る件数（ふつうは 1 件） */
export const ISSUES = 3;

type Asked = { head: string; body: string };
type Target = { client: GithubClient; owner: string; repo: string };

async function pusher({ client, owner, repo }: Target, head: string): Promise<string | null> {
  const read = await answerOf(() =>
    client.request("GET /repos/{owner}/{repo}/activity", {
      owner,
      repo,
      ref: `refs/heads/${head}`,
      per_page: ROWS,
    }),
  );
  const found = lastPusher(read.json);
  if (found === null)
    console.error("ブランチに push した人が分かりませんでした", { status: read.status });
  return found;
}

/** 閉じる Issue の担当者（その Issue に対応している人） */
async function issueAssignee({ client, owner, repo }: Target, body: string) {
  for (const issue of closingIssues(body, `${owner}/${repo}`).slice(0, ISSUES)) {
    const read = await answerOf(() =>
      client.request("GET /repos/{owner}/{repo}/issues/{issue_number}", {
        owner,
        repo,
        issue_number: issue,
      }),
    );
    const found = firstAssignee(read.json);
    if (found !== null) return found;
  }
  return null;
}

async function find(env: ReadTokenEnv, deps: Deps, asked: Asked): Promise<string | null> {
  const token = await readToken(env, deps.fetch, deps.now());
  if (token === undefined) return null;
  const [owner = "", repo = ""] = (env.GITHUB_REPOSITORY ?? "").split("/");
  const client = githubClient({
    token,
    fetcher: deps.fetch,
    userAgent: "routines-metrics",
    baseUrl: env.GITHUB_API_URL,
    timeoutMs: LIMIT_MS,
  });
  const target = { client, owner, repo };
  return (await pusher(target, asked.head)) ?? (await issueAssignee(target, asked.body));
}

const giveUp = async (): Promise<null> => {
  await scheduler.wait(LIMIT_MS);
  return null;
};

/** PR の担当者にする人。ブランチに最後に push した人、分からなければ閉じる Issue の担当者。どちらも分からなければ null */
export const pullPersonOf = (env: ReadTokenEnv, deps: Deps, asked: Asked): Promise<string | null> =>
  Promise.race([find(env, deps, asked), giveUp()]);
