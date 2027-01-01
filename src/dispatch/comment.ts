import { isShadow } from "../director/contract.ts";
import { repositoryOf } from "../repository/repository.ts";
import { writeResult, type CommentRequest, type WriteResult } from "./core/dispatch.ts";
import type { Deps } from "./deps.ts";
import { writeOnce, writeTokenFor } from "./github-call.ts";
import { failedCall, notConfigured, REPOSITORY, type WriteOutcome } from "./write.ts";

/**
 * Issue にコメントを書く頼みを受ける（refined-interactive・researched の決まった文・範囲の外にした仕事の知らせ・残りを続けるかの知らせ）。影のときは、書かずに、書くはずだった
 * 中身を残して捨てる。同じ Issue・回・種類のコメントを、もう書いていれば（comment_writes）書かない（同じ回で 2 回書かない）。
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
    const token = await writeTokenFor(env, d, "issue");
    if (!token || !REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")) outcome = notConfigured();
    else if (await commentWritten(env, repository, request)) {
      outcome = {
        verdict: { kind: "ok" },
        detail: "unchanged",
        httpStatus: null,
        graphql: null,
      };
    } else {
      outcome = await writeOnce({ env, token, d, attempts: message.attempts }, (client, repo) =>
        client.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
          ...repo,
          issue_number: request.issue,
          body: request.body,
        }),
      );
    }
  } catch (error) {
    outcome = failedCall(error, "コメントを書けませんでした");
  }
  const result = writeResult(outcome.verdict, outcome.detail, message.attempts);
  await recordComment(env, {
    repository,
    issue: request.issue,
    run: request.run,
    note: request.note,
    result,
    httpStatus: outcome.httpStatus,
    attempts: message.attempts,
    at: d.now(),
  });
  if (result === "retry" && outcome.verdict.kind === "retry") {
    message.retry({ delaySeconds: outcome.verdict.delaySeconds });
  } else message.ack();
}

/** 種類の列を足さずに、同じ回のほかの種類のコメントと見分けるための、行の id の頭（refined-interactive などの決まった文では空） */
const idHead = (note: CommentRequest["note"]): string => (note === undefined ? "" : `${note}:`);

async function recordComment(
  env: Env,
  row: {
    repository: string;
    issue: number;
    run: number;
    note: CommentRequest["note"];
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
        `${idHead(row.note)}${crypto.randomUUID()}`,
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

/** 同じ Issue・回・種類のコメントを、もう書いたか（読めなければ書いていないとして書く） */
async function commentWritten(
  env: Env,
  repository: string,
  request: CommentRequest,
): Promise<boolean> {
  // UUID に `:` は無いので、頭の無い種類は `:` の無い行だけを見る
  const head = idHead(request.note);
  try {
    const row = await env.DB.prepare(
      `SELECT 1 AS found FROM comment_writes
       WHERE repository = ? AND issue = ? AND run = ? AND result = 'written'
         AND substr(id, 1, instr(id, ':')) = ? LIMIT 1`,
    )
      .bind(repository, request.issue, request.run, head)
      .first();
    return row !== null;
  } catch (error) {
    console.error("書いたコメントを D1 から読めませんでした", request.issue, error);
    return false;
  }
}
