/**
 * App の名前で書く受け手（approval-check.ts・merge-protections.ts・trunk-enqueue.ts）が、GitHub に聞く口
 */
import { DEFAULT_RETRY_AFTER_SECONDS, type GithubVerdict } from "./core/dispatch.ts";
import type { WriteUse } from "./core/write-permissions.ts";
import type { Deps } from "./deps.ts";
import { githubCall, writeClient, writeTokenFor } from "./github-call.ts";
import { notConfigured, REPOSITORY } from "./write.ts";

export const RETRY: GithubVerdict = { kind: "retry", delaySeconds: DEFAULT_RETRY_AFTER_SECONDS };

/** GitHub に聞けなかった（やり直すかは verdict が決める） */
export class Unanswered extends Error {
  readonly verdict: GithubVerdict;
  constructor(verdict: GithubVerdict) {
    super("GitHub に聞けませんでした");
    this.verdict = verdict;
  }
}

/** 個人のトークンではチェックを書けないので倒さない。App のトークンを作れなければ、投げて受け直す */
export async function appGithub(env: Env, attempts: number, d: Deps, use: WriteUse = "approval") {
  const appOnly = { ...env, GITHUB_WRITE_TOKEN: undefined };
  const token = await writeTokenFor(appOnly as unknown as Env, d, use);
  if (!token || !REPOSITORY.test(env.GITHUB_REPOSITORY ?? ""))
    throw new Unanswered(notConfigured().verdict);
  const { client, repo } = writeClient(env, token, d);
  return {
    repo,
    appId: (env as { GITHUB_APP_ID?: string }).GITHUB_APP_ID,
    ask: (route: string, params: object) =>
      githubCall(d, () => client.request(route, { ...repo, ...params }), attempts),
  };
}
