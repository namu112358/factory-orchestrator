import { isShadow } from "../director/contract.ts";
import { namingOf } from "../repository/naming.ts";
import {
  graphqlError,
  MARK_READY_MUTATION,
  markedReady,
  readyCheck,
  writeResult,
  type GithubVerdict,
  type ReadyRequest,
} from "./core/dispatch.ts";
import type { Deps, LabelDirector } from "./deps.ts";
import { githubCall, githubHeaders } from "./github-call.ts";
import { failedCall, notConfigured, recordWrite, REPOSITORY, type WriteOutcome } from "./write.ts";

/**
 * PR を Ready for Review にする頼みを受ける（GitHub への写しのキュー）。影のときは書かずに捨てる。
 * PR を読み、まだ Issue のブランチ（このリポジトリのもの）で開いていて、頭の commit が頼みの sha で、draft のときだけ、GraphQL の
 * markPullRequestReadyForReview を呼ぶ（REST では draft を外せない）。もう Ready・古い頼みは、何もせずに受け取る。
 * 上限と 5xx は遅らせて受け直す。ほかの失敗はやり直しても無駄なので、あきらめる。あきらめたら指揮に知らせ、人待ちにする
 * （Mergify は draft を入れないので、待ってもマージされない）。結果は、受け取るたびに D1 の github_writes に残す
 * （GraphQL の誤りの種類と文の先頭も）。
 */
export async function handleReady(
  message: Message<ReadyRequest>,
  env: Env,
  director: LabelDirector,
  d: Deps,
): Promise<void> {
  const request = message.body;
  if (isShadow(env.DIRECTOR_MODE)) {
    console.warn("影なので、PR を Ready にせずに捨てます", request);
    message.ack();
    return;
  }
  let outcome: WriteOutcome;
  try {
    outcome = await markReady(env, request, message.attempts, d);
  } catch (error) {
    outcome = failedCall(error, "PR を Ready にできませんでした");
  }
  const result = writeResult(outcome.verdict, outcome.detail, message.attempts);
  await recordWrite(env, {
    issue: request.issue,
    kind: "ready",
    pr: request.pr,
    sha: request.sha,
    result,
    httpStatus: outcome.httpStatus,
    graphql: outcome.graphql,
    attempts: message.attempts,
    at: d.now(),
  });
  if (result === "retry" && outcome.verdict.kind === "retry") {
    message.retry({ delaySeconds: outcome.verdict.delaySeconds });
    return;
  }
  if (result === "gave-up") {
    console.error("PR を Ready にするのをあきらめました", request);
    try {
      await director.readyFailed(request);
    } catch (error) {
      // 知らせられなくても、あきらめたことは D1 の github_writes に残る（人待ちには入らない）
      console.error("Ready にするのをあきらめたことを指揮に知らせられませんでした", error);
    }
  }
  message.ack();
}

async function markReady(
  env: Env,
  request: ReadyRequest,
  attempts: number,
  d: Deps,
): Promise<WriteOutcome> {
  const token = env.GITHUB_WRITE_TOKEN;
  if (!token || !REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")) return notConfigured();
  const api = env.GITHUB_API_URL || "https://api.github.com";
  const headers = githubHeaders(token);
  const read = await githubCall(
    d,
    `${api}/repos/${env.GITHUB_REPOSITORY}/pulls/${request.pr}`,
    { method: "GET", headers },
    attempts,
  );
  const answer = (detail: WriteOutcome["detail"], verdict: GithubVerdict, status: number) => ({
    verdict,
    detail,
    httpStatus: status,
    graphql: null,
  });
  if (read.verdict.kind !== "ok") return answer("written", read.verdict, read.status);
  const check = readyCheck(request, read.body, namingOf(env));
  if (check.kind !== "go") {
    if (check.kind === "stale") console.warn("古い頼みなので、PR を Ready にしません", request);
    return answer(check.kind === "stale" ? "stale" : "unchanged", { kind: "ok" }, read.status);
  }
  const write = await githubCall(
    d,
    `${api}/graphql`,
    {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ query: MARK_READY_MUTATION, variables: { id: check.nodeId } }),
    },
    attempts,
  );
  if (write.verdict.kind !== "ok") return answer("written", write.verdict, write.status);
  if (!markedReady(write.body)) {
    const graphql = graphqlError(write.body);
    console.error("GraphQL の答えが、Ready になったことを示しません", request, graphql?.type);
    return { verdict: { kind: "fatal" }, detail: "written", httpStatus: write.status, graphql };
  }
  return answer("written", { kind: "ok" }, write.status);
}
