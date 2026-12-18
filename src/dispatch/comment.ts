import { isShadow } from "../director/contract.ts";
import { repositoryOf } from "../repository/repository.ts";
import { writeResult, type CommentRequest, type WriteResult } from "./core/dispatch.ts";
import type { Deps } from "./deps.ts";
import { githubCall, githubHeaders } from "./github-call.ts";
import { failedCall, notConfigured, REPOSITORY, type WriteOutcome } from "./write.ts";

/**
 * Issue にコメントを書く頼みを受ける（refined-interactive の決まった文）。影のときは、書かずに、書くはずだった
 * 中身を残して捨てる。同じ Issue・回のコメントを、もう書いていれば（comment_writes）書かない（同じ回で 2 回書かない）。
 * 上限と 5xx は遅らせて受け直し、ほかの失敗はあきらめる。結果は D1 の comment_writes に残す。ほかの処理は止めない
 */
export async function handleComment(
  message: Message<unknown>,
  request: CommentRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  if (isShadow(env.DIRECTOR_MODE)) {
    console.warn("影なので、コメントを書かずに捨てます", request);
    message.ack();
    return;
  }
  const repository = repositoryOf(env);
  let outcome: WriteOutcome;
  try {
    const token = env.GITHUB_WRITE_TOKEN;
    if (!token || !REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")) outcome = notConfigured();
    else if (await commentWritten(env, repository, request)) {
      outcome = {
        verdict: { kind: "ok" },
        detail: "unchanged",
        httpStatus: null,
        graphql: null,
      };
    } else {
      const api = env.GITHUB_API_URL || "https://api.github.com";
      const call = await githubCall(
        d,
        `${api}/repos/${env.GITHUB_REPOSITORY}/issues/${request.issue}/comments`,
        {
          method: "POST",
          headers: { ...githubHeaders(token), "content-type": "application/json" },
          body: JSON.stringify({ body: request.body }),
        },
        message.attempts,
      );
      outcome = {
        verdict: call.verdict,
        detail: "written",
        httpStatus: call.status,
        graphql: null,
      };
    }
  } catch (error) {
    outcome = failedCall(error, "コメントを書けませんでした");
  }
  const result = writeResult(outcome.verdict, outcome.detail, message.attempts);
  await recordComment(env, {
    repository,
    issue: request.issue,
    run: request.run,
    result,
    httpStatus: outcome.httpStatus,
    attempts: message.attempts,
    at: d.now(),
  });
  if (result === "retry" && outcome.verdict.kind === "retry") {
    message.retry({ delaySeconds: outcome.verdict.delaySeconds });
  } else message.ack();
}

async function recordComment(
  env: Env,
  row: {
    repository: string;
    issue: number;
    run: number;
    result: WriteResult;
    httpStatus: number | null;
    attempts: number;
    at: number;
  },
): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO comment_writes (repository, id, issue, run, result, http_status, attempts, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        row.repository,
        crypto.randomUUID(),
        row.issue,
        row.run,
        row.result,
        row.httpStatus,
        row.attempts,
        row.at,
      )
      .run();
  } catch (error) {
    console.error("コメントの書き込みの結果を D1 に残せませんでした", row.issue, error);
  }
}

/** 同じ Issue・回のコメントを、もう書いたか（読めなければ書いていないとして書く） */
async function commentWritten(
  env: Env,
  repository: string,
  request: CommentRequest,
): Promise<boolean> {
  try {
    const row = await env.DB.prepare(
      `SELECT 1 AS found FROM comment_writes
       WHERE repository = ? AND issue = ? AND run = ? AND result = 'written' LIMIT 1`,
    )
      .bind(repository, request.issue, request.run)
      .first();
    return row !== null;
  } catch (error) {
    console.error("書いたコメントを D1 から読めませんでした", request.issue, error);
    return false;
  }
}
