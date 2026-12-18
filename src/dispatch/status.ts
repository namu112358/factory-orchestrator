import { isShadow } from "../director/contract.ts";
import { repositoryOf } from "../repository/repository.ts";
import { writeResult, type StatusRequest, type WriteResult } from "./core/dispatch.ts";
import type { Deps } from "./deps.ts";
import { githubCall, githubHeaders } from "./github-call.ts";
import { failedCall, notConfigured, REPOSITORY, type WriteOutcome } from "./write.ts";

/**
 * Issue のステータスを書く頼みを受ける（PLAN_WRITE_STATUS が "true" のときだけ届く）。影のときは書かずに捨てる。
 * Issue の PATCH の status に名前を渡す。上限と 5xx は遅らせて受け直し、ほかの失敗はあきらめる。結果は D1 の status_writes に
 * 残す（github_writes の kind は CHECK で label・ready に限られるため。migrations/0024_plan_engine.sql）。ほかの処理は止めない
 */
export async function handleStatus(
  message: Message<unknown>,
  request: StatusRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  if (isShadow(env.DIRECTOR_MODE)) {
    console.warn("影なので、ステータスを書かずに捨てます", request);
    message.ack();
    return;
  }
  let outcome: WriteOutcome;
  try {
    const token = env.GITHUB_WRITE_TOKEN;
    if (!token || !REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")) outcome = notConfigured();
    else {
      const api = env.GITHUB_API_URL || "https://api.github.com";
      const call = await githubCall(
        d,
        `${api}/repos/${env.GITHUB_REPOSITORY}/issues/${request.issue}`,
        {
          method: "PATCH",
          headers: { ...githubHeaders(token), "content-type": "application/json" },
          body: JSON.stringify({ status: request.name }),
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
    outcome = failedCall(error, "ステータスを書けませんでした");
  }
  const result = writeResult(outcome.verdict, outcome.detail, message.attempts);
  await recordStatus(env, {
    issue: request.issue,
    name: request.name,
    result,
    httpStatus: outcome.httpStatus,
    attempts: message.attempts,
    at: d.now(),
  });
  if (result === "retry" && outcome.verdict.kind === "retry") {
    message.retry({ delaySeconds: outcome.verdict.delaySeconds });
  } else message.ack();
}

async function recordStatus(
  env: Env,
  row: {
    issue: number;
    name: string;
    result: WriteResult;
    httpStatus: number | null;
    attempts: number;
    at: number;
  },
): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO status_writes (id, issue, name, result, http_status, attempts, at, repository)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        crypto.randomUUID(),
        row.issue,
        row.name,
        row.result,
        row.httpStatus,
        row.attempts,
        row.at,
        repositoryOf(env),
      )
      .run();
  } catch (error) {
    console.error("ステータスの書き込みの結果を D1 に残せませんでした", row.issue, error);
  }
}
