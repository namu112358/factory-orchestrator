/**
 * 列から外れた・門のチェックが付かない AI が作った PR の頭を替える（土台を取り込む・空の commit を積む）頼みの受け手（GitHub への写しのキュー。判定は src/director/core/requeue.ts）。
 */
import { isShadow } from "../director/contract.ts";
import { namingOf } from "../repository/naming.ts";
import { DEFAULT_RETRY_AFTER_SECONDS, type GithubVerdict, writeResult } from "./core/dispatch.ts";
import {
  branchOf,
  EMPTY_COMMIT_MESSAGE,
  shaOf,
  treeOf,
  type UpdateBranchRequest,
  updateBranchCheck,
  updateBranchStale,
} from "./core/update-branch.ts";
import { githubCall, writeClient, writeTokenFor } from "./github-call.ts";

const REPOSITORY = /^[\w.-]+\/[\w.-]+$/u;

type Deps = {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  now: () => number;
};

/**
 * 影のときは書かずに捨てる。PR を読み、まだ Issue のブランチで開いていて、draft でなく（門のチェックのための頼みと、積む回の PR の頼みは draft でもよい）、頭の commit が頼みの sha のときだけ、
 * `PUT /pulls/{n}/update-branch` を expected_head_sha 付きで呼ぶ（merge commit を積む。rebase・force push はしない）。取り込むものが無い頼み（empty）では、空の commit を積む。
 * 422（頭が替わった・もう追いついている・衝突）と、確かめで外れた頼みは、古い頼みとして捨てる。上限と 5xx は遅らせて受け直し、
 * ほかの失敗はあきらめる。取り込めなかったときは、オーケストレーターが頭の替わらないのを見て、人待ちにするか、間を置いて頼み直す（requeue.ts）ので、ここでは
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
  const token = await writeTokenFor(env, d, "branch");
  if (!token || !REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")) {
    console.error("GitHub の書き込みのトークンかリポジトリの名前が置かれていません");
    return { verdict: { kind: "fatal" }, detail: "written" };
  }
  const { client, repo } = writeClient(env, token, d);
  const pull = { ...repo, pull_number: request.pr };
  const read = await githubCall(
    d,
    () => client.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", pull),
    attempts,
  );
  if (read.verdict.kind !== "ok") return { verdict: read.verdict, detail: "written" };
  if (updateBranchCheck(request, read.body, namingOf(env)) === "stale") {
    console.warn("古い頼みなので、PR に土台を取り込みません", request);
    return { verdict: { kind: "ok" }, detail: "stale" };
  }
  const call: GitCall = (send) => githubCall(d, () => send(client), attempts);
  return moveHead(call, pull, request, branchOf(read.body));
}

async function moveHead(
  call: GitCall,
  pull: { owner: string; repo: string; pull_number: number },
  request: UpdateBranchRequest,
  branch: string,
): Promise<{ verdict: GithubVerdict; detail: "written" | "stale" }> {
  const { owner, repo } = pull;
  const write =
    request.empty === true
      ? await pushEmptyCommit(call, { owner, repo }, request.sha, branch)
      : await call((c) =>
          c.request("PUT /repos/{owner}/{repo}/pulls/{pull_number}/update-branch", {
            ...pull,
            expected_head_sha: request.sha,
          }),
        );
  if (updateBranchStale(write.status)) {
    console.warn("GitHub が断りました（頭が替わった・追いついている・衝突）", request);
    return { verdict: { kind: "ok" }, detail: "stale" };
  }
  return { verdict: write.verdict, detail: "written" };
}

type Client = ReturnType<typeof writeClient>["client"];
type GitCall = (
  send: (client: Client) => Promise<Awaited<ReturnType<Client["request"]>>>,
) => ReturnType<typeof githubCall>;

/**
 * 頭と同じ中身の commit を、頭の次に積む。早送りだけ（force しない）なので、その間に積まれた commit は消さない。
 * 途中で落ちて受け直しても、残るのはどこからも指されない commit だけ
 */
async function pushEmptyCommit(
  call: GitCall,
  repo: { owner: string; repo: string },
  sha: string,
  branch: string,
): ReturnType<typeof githubCall> {
  const head = await call((c) =>
    c.request("GET /repos/{owner}/{repo}/git/commits/{commit_sha}", { ...repo, commit_sha: sha }),
  );
  const tree = treeOf(head.body);
  if (head.verdict.kind !== "ok" || tree === null) return unread(head);
  const commit = { message: EMPTY_COMMIT_MESSAGE, tree, parents: [sha] };
  const made = await call((c) =>
    c.request("POST /repos/{owner}/{repo}/git/commits", { ...repo, ...commit }),
  );
  const next = shaOf(made.body);
  if (made.verdict.kind !== "ok" || next === null) return unread(made);
  const to = { ref: `heads/${branch}`, sha: next, force: false };
  return call((c) => c.request("PATCH /repos/{owner}/{repo}/git/refs/{ref}", { ...repo, ...to }));
}

/** 通ったのに形の合わない答えを、書けたと読まない */
const unread = (
  answer: Awaited<ReturnType<typeof githubCall>>,
): Awaited<ReturnType<typeof githubCall>> =>
  answer.verdict.kind === "ok" ? { ...answer, verdict: { kind: "fatal" } } : answer;
