/**
 * 列から外れた係の PR に土台を取り込む頼みの受け手（GitHub への写しのキュー。判定は src/director/core/requeue.ts）。
 */
import { isShadow } from "../director/contract.ts";
import { namingOf } from "../repository/naming.ts";
import { DEFAULT_RETRY_AFTER_SECONDS, type GithubVerdict, writeResult } from "./core/dispatch.ts";
import {
  type UpdateBranchRequest,
  updateBranchCheck,
  updateBranchStale,
} from "./core/update-branch.ts";
import { githubCall, githubHeaders } from "./github-call.ts";

const REPOSITORY = /^[\w.-]+\/[\w.-]+$/u;

type Deps = {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  now: () => number;
};

/**
 * 影のときは書かずに捨てる。PR を読み、まだ Issue のブランチで開いていて、draft でなく、頭の commit が頼みの sha のときだけ、
 * `PUT /pulls/{n}/update-branch` を expected_head_sha 付きで呼ぶ（merge commit を積む。rebase・force push はしない）。
 * 422（頭が替わった・もう追いついている・衝突）と、確かめで外れた頼みは、古い頼みとして捨てる。上限と 5xx は遅らせて受け直し、
 * ほかの失敗はあきらめる。取り込めなかったときは、指揮が頭の替わらないのを見て人待ちにする（REQUEUE_HOLD_MS）ので、ここでは
 * 知らせない。結果はログに残す（D1 の github_writes の kind は CHECK で label・ready に限られる。見直しの記録の actions に残る）
 */
export async function handleUpdateBranch(
  message: Message<unknown>,
  request: UpdateBranchRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  if (isShadow(env.DIRECTOR_MODE)) {
    console.warn("影なので、PR に土台を取り込まずに捨てます", request);
    message.ack();
    return;
  }
  let verdict: GithubVerdict;
  let detail: "written" | "stale" = "written";
  try {
    const result = await updateBranch(env, request, message.attempts, d);
    verdict = result.verdict;
    detail = result.detail;
  } catch (error) {
    console.error("PR に土台を取り込めませんでした", error);
    verdict = { kind: "retry", delaySeconds: DEFAULT_RETRY_AFTER_SECONDS };
  }
  const result = writeResult(verdict, detail, message.attempts);
  console.log("PR に土台を取り込む頼み", { ...request, result, attempts: message.attempts });
  if (result === "retry" && verdict.kind === "retry") {
    message.retry({ delaySeconds: verdict.delaySeconds });
    return;
  }
  message.ack();
}

async function updateBranch(
  env: Env,
  request: UpdateBranchRequest,
  attempts: number,
  d: Deps,
): Promise<{ verdict: GithubVerdict; detail: "written" | "stale" }> {
  const token = env.GITHUB_WRITE_TOKEN;
  if (!token || !REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")) {
    console.error("GitHub の書き込みのトークンかリポジトリの名前が置かれていません");
    return { verdict: { kind: "fatal" }, detail: "written" };
  }
  const api = env.GITHUB_API_URL || "https://api.github.com";
  const url = `${api}/repos/${env.GITHUB_REPOSITORY}/pulls/${request.pr}`;
  const headers = githubHeaders(token);
  const read = await githubCall(d, url, { method: "GET", headers }, attempts);
  if (read.verdict.kind !== "ok") return { verdict: read.verdict, detail: "written" };
  if (updateBranchCheck(request, read.body, namingOf(env)) === "stale") {
    console.warn("古い頼みなので、PR に土台を取り込みません", request);
    return { verdict: { kind: "ok" }, detail: "stale" };
  }
  const write = await githubCall(
    d,
    `${url}/update-branch`,
    {
      method: "PUT",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ expected_head_sha: request.sha }),
    },
    attempts,
  );
  if (updateBranchStale(write.status)) {
    console.warn("GitHub が取り込みを断りました（頭が替わった・追いついている・衝突）", request);
    return { verdict: { kind: "ok" }, detail: "stale" };
  }
  return { verdict: write.verdict, detail: "written" };
}
