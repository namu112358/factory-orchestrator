import { Unanswered } from "./app-github.ts";
import type { Deps } from "./deps.ts";
import { githubCall } from "./github-call.ts";
import { readerOf } from "./label-ask.ts";

/** 読むだけの受け手が、GitHub に聞く口。1 回呼んで本文を返す。missing の番号の答えは null、ほかの失敗は Unanswered を投げる */
export type GithubAsk = (
  route: string,
  params: object,
  missing?: readonly number[],
) => Promise<unknown>;

export async function githubAsk(env: Env, d: Deps, attempts: number): Promise<GithubAsk> {
  const { client, repo } = await readerOf(env, d);
  return async (route, params, missing = []) => {
    const call = () => client.request(route, { ...repo, ...params });
    const { verdict, body, status } = await githubCall(d, call, attempts);
    if (missing.includes(status)) return null;
    if (verdict.kind !== "ok") throw new Unanswered(verdict);
    return body;
  };
}
