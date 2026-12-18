/**
 * 写しの受け手（ready.ts・status.ts・comment.ts・update-branch.ts）が GitHub の REST を 1 回呼ぶ口。答えの読み方は core/dispatch.ts の
 * classifyGithubResponse
 */
import { GITHUB_API_VERSION } from "../github/api.ts";
import { classifyGithubResponse, type GithubVerdict } from "./core/dispatch.ts";

export const CALL_TIMEOUT_MS = 30_000;

type CallDeps = {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  now: () => number;
};

export function githubHeaders(token: string): Record<string, string> {
  return {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "x-github-api-version": GITHUB_API_VERSION,
    "user-agent": "routines-metrics",
  };
}

export async function githubCall(
  d: CallDeps,
  url: string,
  init: RequestInit,
  attempts: number,
): Promise<{ verdict: GithubVerdict; body: unknown; status: number }> {
  const response = await d.fetch(url, { ...init, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
  const body: unknown = response.ok ? await response.json().catch(() => null) : null;
  if (!response.ok) await response.body?.cancel();
  const h = response.headers;
  const verdict = classifyGithubResponse(
    {
      status: response.status,
      retryAfter: h.get("retry-after"),
      rateLimitRemaining: h.get("x-ratelimit-remaining"),
      rateLimitReset: h.get("x-ratelimit-reset"),
    },
    false,
    attempts,
    d.now(),
  );
  return { verdict, body, status: response.status };
}
