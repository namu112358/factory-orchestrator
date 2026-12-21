import { isShadow } from "../director/contract.ts";
import {
  parentCloseComment,
  type ParentIssueRequest,
  parentVerdict,
} from "../github/core/parent-issue.ts";
import { DEFAULT_RETRY_AFTER_SECONDS, type GithubVerdict, writeResult } from "./core/dispatch.ts";
import type { Deps } from "./deps.ts";
import { githubCall, writeClient, writeTokenFor } from "./github-call.ts";
import { REPOSITORY } from "./write.ts";

type Outcome = { verdict: GithubVerdict; detail: "written" | "unchanged"; reason: string };

/**
 * 子の Issue が閉じたときに、子がすべて閉じた親を閉じる頼みの受け手（積むのは受け口。src/ingest/ingest.ts）。
 * 親は `GET /issues/{子}/parent` の 1 回で読む（子の数・本文・ラベル・状態がすべて入る）。影のときは書かずに、
 * 書くはずだった中身をログに残して捨てる。親が閉じていれば書かないので、同じ頼みを 2 回受けても結果は同じ。
 * 上限と 5xx は遅らせて受け直し、ほかの失敗はあきらめる。結果はログに残す
 * （D1 の github_writes の kind は CHECK で label・ready に限られる）
 */
export async function handleParentIssue(
  message: Message<unknown>,
  request: ParentIssueRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  let outcome: Outcome;
  try {
    outcome = await closeParent(env, request, message.attempts, d);
  } catch (error) {
    console.error("親の Issue を確かめられませんでした", error);
    outcome = {
      verdict: { kind: "retry", delaySeconds: DEFAULT_RETRY_AFTER_SECONDS },
      detail: "written",
      reason: "error",
    };
  }
  const result = writeResult(outcome.verdict, outcome.detail, message.attempts);
  console.log("親の Issue を閉じる頼み", {
    child: request.child,
    reason: outcome.reason,
    result,
    attempts: message.attempts,
  });
  if (result === "retry" && outcome.verdict.kind === "retry") {
    message.retry({ delaySeconds: outcome.verdict.delaySeconds });
    return;
  }
  if (result === "gave-up") console.error("親の Issue を閉じるのをあきらめました", message.id);
  message.ack();
}

type Call = { github: ReturnType<typeof writeClient>; attempts: number; d: Deps };

async function closeParent(
  env: Env,
  request: ParentIssueRequest,
  attempts: number,
  d: Deps,
): Promise<Outcome> {
  const token = await writeTokenFor(env, d, "issue");
  if (!token || !REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")) {
    console.error("GitHub の書き込みのトークンかリポジトリの名前が置かれていません");
    return { verdict: { kind: "fatal" }, detail: "written", reason: "not-configured" };
  }
  const call: Call = { github: writeClient(env, token, d), attempts, d };
  const found = await readParent(call, request.child);
  if (typeof found !== "number") return found;
  const body = parentCloseComment(request.child);
  if (isShadow(env.DIRECTOR_MODE)) {
    console.warn("影なので、親の Issue を閉じずに捨てます", { parent: found, body });
    return { verdict: { kind: "ok" }, detail: "unchanged", reason: "shadow" };
  }
  return writeClose(call, found, body);
}

/** 閉じる親の番号。閉じないなら、そのときの結果 */
async function readParent(
  { github: { client, repo }, attempts, d }: Call,
  child: number,
): Promise<number | Outcome> {
  const parent = await githubCall(
    d,
    () =>
      client.request("GET /repos/{owner}/{repo}/issues/{issue_number}/parent", {
        ...repo,
        issue_number: child,
      }),
    attempts,
  );
  if (parent.status === 404)
    return { verdict: { kind: "ok" }, detail: "unchanged", reason: "no-parent" };
  if (parent.verdict.kind !== "ok")
    return { verdict: parent.verdict, detail: "written", reason: "read-failed" };
  const verdict = parentVerdict(parent.body);
  return verdict.close
    ? verdict.parent
    : { verdict: { kind: "ok" }, detail: "unchanged", reason: verdict.reason };
}

async function writeClose(
  { github: { client, repo }, attempts, d }: Call,
  parent: number,
  body: string,
): Promise<Outcome> {
  const comment = await githubCall(
    d,
    () =>
      client.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
        ...repo,
        issue_number: parent,
        body,
      }),
    attempts,
  );
  if (comment.verdict.kind !== "ok")
    return { verdict: comment.verdict, detail: "written", reason: "comment-failed" };
  const close = await githubCall(
    d,
    () =>
      client.request("PATCH /repos/{owner}/{repo}/issues/{issue_number}", {
        ...repo,
        issue_number: parent,
        state: "closed",
        state_reason: "completed",
      }),
    attempts,
  );
  return { verdict: close.verdict, detail: "written", reason: "closed" };
}
