import { isShadow } from "../director/contract.ts";
import type { GithubClient } from "../github/client.ts";
import { UnmadeWriteToken } from "../github/read-token.ts";
import { namingOf } from "../repository/naming.ts";
import { directorOf } from "../repository/scope.ts";
import {
  graphqlError,
  MARK_READY_MUTATION,
  markedReady,
  readyCheck,
  writeResult,
  type GithubVerdict,
  type ReadyCheck,
  type ReadyRequest,
} from "./core/dispatch.ts";
import type { Deps, LabelDirector } from "./deps.ts";
import { appTokenFor, githubCall, writeClient, writeTokenFor } from "./github-call.ts";
import { settlePeople } from "./pull-people.ts";
import { failedCall, notConfigured, recordWrite, REPOSITORY, type WriteOutcome } from "./write.ts";

/**
 * PR を Ready for Review にする頼みを受ける（GitHub への写しのキュー）。影のときは書かずに捨てる。
 * PR を読み、まだ Issue のブランチ（このリポジトリのもの。会話で進めた PR は、受け持てる形で next:human が無い）で開いていて、頭の commit が頼みの sha で、draft のときだけ、GraphQL の
 * markPullRequestReadyForReview を呼ぶ（REST では draft を外せない）。もう Ready・古い頼みは、何もせずに受け取る。
 * Ready にできた（もう Ready も）ら、回の持ち主を担当者に足し、危険度の高い Issue なら持ち主にレビューを頼む（pull-people.ts）。
 * 上限と 5xx は遅らせて受け直す。ほかの失敗はやり直しても無駄なので、あきらめる。あきらめたらオーケストレーターに知らせ、人待ちにする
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
  let outcome: ReadyOutcome;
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
  // Ready にはできた。担当者・レビューだけを受け直す（次は Ready 済みとして読み、足りない分だけ頼む）
  if (outcome.peopleRetry !== undefined && outcome.peopleRetry !== null) {
    message.retry({ delaySeconds: outcome.peopleRetry });
    return;
  }
  if (result === "gave-up") {
    console.error("PR を Ready にするのをあきらめました", request);
    try {
      await director.readyFailed(request);
    } catch (error) {
      // 知らせられなくても、あきらめたことは D1 の github_writes に残る（人待ちには入らない）
      console.error(
        "Ready にするのをあきらめたことをオーケストレーターに知らせられませんでした",
        error,
      );
    }
  }
  message.ack();
}

/** peopleRetry: 担当者・レビューを頼むのを受け直す遅れ（秒。受け直さなければ null） */
type ReadyOutcome = WriteOutcome & { peopleRetry?: number | null };

/**
 * App に Contents の書き込みが無くて断られたときだけ、pull の権限に倒す（公開のリポジトリは、それでも Ready にできる）。
 * 一時的に作れないだけで倒すと、非公開のリポジトリでは FORBIDDEN で断られ、受け直さずに人待ちになる
 */
async function readyUse(env: Env, d: Deps): Promise<"ready" | "pull"> {
  try {
    await appTokenFor(env, d, "ready");
  } catch (error) {
    if (error instanceof UnmadeWriteToken && error.refused) return "pull";
  }
  return "ready";
}

async function markReady(
  env: Env,
  request: ReadyRequest,
  attempts: number,
  d: Deps,
): Promise<ReadyOutcome> {
  const token = await writeTokenFor(env, d, await readyUse(env, d));
  if (!token || !REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")) return notConfigured();
  const { client, repo } = writeClient(env, token, d);
  const read = await githubCall(
    d,
    () =>
      client.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
        ...repo,
        pull_number: request.pr,
      }),
    attempts,
  );
  if (read.verdict.kind !== "ok") return answered("written", read.verdict, read.status);
  return await writeReady(env, d, { client, repo, request, attempts }, read);
}

const answered = (
  detail: WriteOutcome["detail"],
  verdict: GithubVerdict,
  httpStatus: number | null,
): WriteOutcome => ({ verdict, detail, httpStatus, graphql: null });

type Writing = {
  client: GithubClient;
  repo: { owner: string; repo: string };
  request: ReadyRequest;
  attempts: number;
};

/** read: さっき読んだ PR の答え */
async function writeReady(
  env: Env,
  d: Deps,
  { client, repo, request, attempts }: Writing,
  read: { body: unknown; status: number | null },
): Promise<ReadyOutcome> {
  const check = await freshCheck(env, request, readyCheck(request, read.body, namingOf(env)));
  if (check.kind === "stale") {
    console.warn("古い頼みなので、PR を Ready にしません", request);
    return answered("stale", { kind: "ok" }, read.status);
  }
  const ready =
    check.kind === "go"
      ? await markReadyByGraphql(d, client, check.nodeId, { request, attempts })
      : answered("unchanged", { kind: "ok" }, read.status);
  if (ready.verdict.kind !== "ok") return ready;
  await keepReady(env, request);
  const target = { client, repo, issue: request.issue, pr: request.pr, attempts };
  return {
    ...ready,
    peopleRetry: await settlePeople(env, d, target, { request, pull: read.body }),
  };
}

/** 会話で進めた PR は、PR の番号を台帳の番号にする（github/core/attended.ts） */
const isAttended = (request: ReadyRequest): boolean => request.issue === request.pr;

/** 受け直す間や合図の遅れの間に人が draft に戻した会話の PR を、また Ready にしない */
async function freshCheck(env: Env, request: ReadyRequest, check: ReadyCheck): Promise<ReadyCheck> {
  if (check.kind !== "go" || !isAttended(request)) return check;
  return (await directorOf(env).wasReady(request)) ? { kind: "stale" } : check;
}

/** 会話で進めた PR だけ。覚えられなくても、Ready にはできている（Ready の Webhook と次の見直しでも覚える） */
async function keepReady(env: Env, request: ReadyRequest): Promise<void> {
  if (!isAttended(request)) return;
  try {
    await directorOf(env).noteReady(request);
  } catch (error) {
    console.error("Ready にしたことをオーケストレーターに知らせられませんでした", request, error);
  }
}

/** GraphQL の誤りも 200 で返るので、Octokit の graphql（誤りを投げる）でなく、答えをそのまま読む */
async function markReadyByGraphql(
  d: Deps,
  client: GithubClient,
  nodeId: string,
  { request, attempts }: { request: ReadyRequest; attempts: number },
): Promise<WriteOutcome> {
  const write = await githubCall(
    d,
    () =>
      client.request("POST /graphql", { query: MARK_READY_MUTATION, variables: { id: nodeId } }),
    attempts,
  );
  if (write.verdict.kind !== "ok" || markedReady(write.body))
    return { verdict: write.verdict, detail: "written", httpStatus: write.status, graphql: null };
  const graphql = graphqlError(write.body);
  console.error("GraphQL の答えが、Ready になったことを示しません", request, graphql?.type);
  return { verdict: { kind: "fatal" }, detail: "written", httpStatus: write.status, graphql };
}
