import {
  classifyGithubResponse,
  labelNames,
  type GithubVerdict,
  type LabelSync,
} from "./core/dispatch.ts";
import type { Deps } from "./deps.ts";
import { CALL_TIMEOUT_MS, githubHeaders } from "./github-call.ts";
import { notConfigured, REPOSITORY, type WriteOutcome } from "./write.ts";

export async function syncLabels(
  env: Env,
  sync: LabelSync,
  attempts: number,
  d: Deps,
): Promise<WriteOutcome> {
  const token = env.GITHUB_WRITE_TOKEN;
  if (!token || !REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")) return notConfigured();
  const base = `${env.GITHUB_API_URL || "https://api.github.com"}/repos/${env.GITHUB_REPOSITORY}/issues/${sync.issue}/labels`;
  const headers = githubHeaders(token);
  let httpStatus: number | null = null;
  // 付けた後に Issue に付いているラベル（POST の答え。付けるものが無ければ GET の答え）。読めなければ null（外す一覧を絞らない）
  let present: string[] | null = null;
  const call = async (url: string, init: RequestInit, removing: boolean) => {
    const response = await d.fetch(url, { ...init, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
    if (!removing && response.ok) {
      present = labelNames(await response.json().catch(() => null));
    } else {
      await response.body?.cancel();
    }
    // 外すラベルが無い 404 は成功に数えるので、残す状態は前の呼び出し（付けたとき）のものにする
    if (!(removing && response.status === 404) || httpStatus === null) httpStatus = response.status;
    return classifyLabelResponse(response, removing, attempts, d.now());
  };
  const done = (verdict: GithubVerdict): WriteOutcome => ({
    verdict,
    detail: "written",
    httpStatus,
    graphql: null,
  });
  // 付けるのが先、外すのが後（core/dispatch.ts の LabelSync）
  if (sync.add.length > 0) {
    const verdict = await call(
      base,
      {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ labels: sync.add }),
      },
      false,
    );
    if (verdict.kind !== "ok") return done(verdict);
  } else if (sync.remove.length > 0) {
    // 付けるものが無い写し（終わった Issue から番のラベルを外す）は、付いているラベルを先に読む
    // （外す一覧は 5 つあり、付いていないものまで 1 つずつ呼ぶと書く手の印の期限を超えうる）
    const verdict = await call(`${base}?per_page=100`, { method: "GET", headers }, false);
    if (verdict.kind !== "ok") return done(verdict);
  }
  // 外すのは、付けた後にまだ付いているものだけ（外す一覧は 4 つまであり、1 つずつ呼ぶと書く手の印の期限を超えうる）
  const remove = present === null ? sync.remove : sync.remove.filter((l) => present?.includes(l));
  for (const label of remove) {
    const verdict = await call(
      `${base}/${encodeURIComponent(label)}`,
      { method: "DELETE", headers },
      true,
    );
    if (verdict.kind !== "ok") return done(verdict);
  }
  return done({ kind: "ok" });
}

function classifyLabelResponse(
  response: Response,
  removing: boolean,
  attempts: number,
  now: number,
): GithubVerdict {
  const h = response.headers;
  return classifyGithubResponse(
    {
      status: response.status,
      retryAfter: h.get("retry-after"),
      rateLimitRemaining: h.get("x-ratelimit-remaining"),
      rateLimitReset: h.get("x-ratelimit-reset"),
    },
    removing,
    attempts,
    now,
  );
}
