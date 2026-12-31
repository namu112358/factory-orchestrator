/**
 * App の名前で書く受け手（approval-check.ts・approval-recall.ts・merge-protections.ts・trunk-enqueue.ts）が、GitHub に聞く口
 */
import { NotFound, type Read } from "../github/pull-verdict.ts";
import { UnmadeWriteToken } from "../github/read-token.ts";
import { DEFAULT_RETRY_AFTER_SECONDS, type GithubVerdict, writeResult } from "./core/dispatch.ts";
import type { WriteUse } from "./core/write-permissions.ts";
import type { Deps } from "./deps.ts";
import { appTokenFor, githubCall, writeClient } from "./github-call.ts";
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

/** 個人のトークンではチェックを書けないので倒さない。App のトークンを作れなければ投げる（受け直すかは、呼ぶ側が決める） */
export async function appGithub(env: Env, attempts: number, d: Deps, use: WriteUse = "approval") {
  const token = await appTokenFor(env, d, use);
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

type Ask = Awaited<ReturnType<typeof appGithub>>["ask"];

/** GET だけの口。404 は NotFound、ほかの失敗は Unanswered を投げる */
export const readVia =
  (ask: Ask): Read =>
  async <T>(path: string, query: Record<string, string> = {}): Promise<T> => {
    const { status, verdict, body } = await ask(`GET /repos/{owner}/{repo}/${path}`, query);
    if (status === 404) throw new NotFound(path);
    if (verdict.kind !== "ok") throw new Unanswered(verdict);
    return body as T;
  };

/** App に権限が無ければ、受け直しても作れない（毎時の頼みのたびに、上限まで受け直さない） */
export function failureOf(error: unknown): GithubVerdict {
  if (error instanceof Unanswered) return error.verdict;
  return error instanceof UnmadeWriteToken && error.refused ? { kind: "fatal" } : RETRY;
}

/** App の名前で書く仕事を 1 つ流し、伝言を片付ける。上限と 5xx は遅らせて受け直し、ほかの失敗はあきらめる。what はログに出す仕事の名前 */
export async function settleWork(
  message: Message<unknown>,
  what: string,
  work: () => Promise<void>,
): Promise<void> {
  let verdict: GithubVerdict = { kind: "ok" };
  try {
    await work();
  } catch (error) {
    console.error("App の名前で書く仕事を終えられませんでした", what, message.body, error);
    verdict = failureOf(error);
  }
  const result = writeResult(verdict, "written", message.attempts);
  if (result === "retry" && verdict.kind === "retry") {
    message.retry({ delaySeconds: verdict.delaySeconds });
    return;
  }
  if (result === "gave-up")
    console.error("App の名前で書く仕事をあきらめました", what, message.body);
  message.ack();
}
