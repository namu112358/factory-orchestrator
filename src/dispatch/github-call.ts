/**
 * 写しの受け手（ready.ts・status.ts・comment.ts・update-branch.ts・labels.ts・main-ci-issue.ts）が GitHub の REST を 1 回呼ぶ口。
 * 答えの読み方は core/dispatch.ts の classifyGithubResponse
 */
import { RequestError } from "@octokit/request-error";

import { type GithubClient, githubClient } from "../github/client.ts";
import { writeToken, type WriteTokenEnv } from "../github/read-token.ts";
import { classifyGithubResponse, type GithubVerdict } from "./core/dispatch.ts";
import { WRITE_PERMISSIONS, type WriteUse } from "./core/write-permissions.ts";
import type { WriteOutcome } from "./write.ts";

export const CALL_TIMEOUT_MS = 30_000;

type CallDeps = {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  now: () => number;
};

/** Octokit の答え（成功・失敗のどちらも） */
type Answer = {
  status: number;
  headers: Record<string, string | number | undefined>;
  data?: unknown;
};

/** 写しを書くトークン。App の値は任意なので、生成した Env の型には無い */
export const writeTokenFor = (env: Env, d: CallDeps, use: WriteUse): Promise<string | undefined> =>
  writeToken(env as Env & WriteTokenEnv, d.fetch, d.now(), {
    use,
    permissions: WRITE_PERMISSIONS[use],
  });

/** App のトークンだけ。個人のトークンには倒さない（App の値が無ければ undefined、作れなければ投げる） */
export const appTokenFor = (env: Env, d: CallDeps, use: WriteUse): Promise<string | undefined> =>
  writeTokenFor({ ...env, GITHUB_WRITE_TOKEN: undefined } as unknown as Env, d, use);

/** 写しを書く Octokit。repository は REPOSITORY で確かめた owner/name */
export function writeClient(
  env: Env,
  token: string,
  d: CallDeps,
): { client: GithubClient; repo: { owner: string; repo: string } } {
  const [owner = "", repo = ""] = (env.GITHUB_REPOSITORY ?? "").split("/");
  return {
    client: githubClient({
      token,
      fetcher: d.fetch,
      userAgent: "routines-metrics",
      baseUrl: env.GITHUB_API_URL,
      timeoutMs: CALL_TIMEOUT_MS,
    }),
    repo: { owner, repo },
  };
}

/** Octokit が 2xx でない答えを誤りにして投げても、答えとして読む。届かなかったときは、元の誤りを投げる */
async function answerOf(call: () => Promise<Answer>): Promise<Answer> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof RequestError && error.response !== undefined) return error.response;
    // Octokit は、届かなかった誤りを status 500 の RequestError に包む
    throw error instanceof RequestError && error.cause !== undefined ? error.cause : error;
  }
}

/** removing: ラベルを外す呼び出し（付いていない 404 も成功に数える） */
export async function githubCall(
  d: CallDeps,
  call: () => Promise<Answer>,
  attempts: number,
  removing = false,
): Promise<{ verdict: GithubVerdict; body: unknown; status: number }> {
  const answer = await answerOf(call);
  const header = (name: string): string | null => {
    const value = answer.headers[name];
    return value === undefined ? null : String(value);
  };
  const ok = answer.status >= 200 && answer.status < 300;
  const verdict = classifyGithubResponse(
    {
      status: answer.status,
      retryAfter: header("retry-after"),
      rateLimitRemaining: header("x-ratelimit-remaining"),
      rateLimitReset: header("x-ratelimit-reset"),
    },
    removing,
    attempts,
    d.now(),
  );
  return { verdict, body: ok ? (answer.data ?? null) : null, status: answer.status };
}

/** 1 回書いて、その答えを書き込みの結果にする */
export async function writeOnce(
  { env, token, d, attempts }: { env: Env; token: string; d: CallDeps; attempts: number },
  call: (client: GithubClient, repo: { owner: string; repo: string }) => Promise<Answer>,
): Promise<WriteOutcome> {
  const { client, repo } = writeClient(env, token, d);
  const answer = await githubCall(d, () => call(client, repo), attempts);
  return { verdict: answer.verdict, detail: "written", httpStatus: answer.status, graphql: null };
}
