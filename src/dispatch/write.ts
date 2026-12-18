import { repositoryOf } from "../repository/repository.ts";
import {
  DEFAULT_RETRY_AFTER_SECONDS,
  type GithubVerdict,
  type GraphqlError,
  type WriteResult,
} from "./core/dispatch.ts";

/** httpStatus: 最後に受けた応答の状態 */
export type WriteOutcome = {
  verdict: GithubVerdict;
  detail: "written" | "unchanged" | "stale";
  httpStatus: number | null;
  graphql: GraphqlError | null;
};

export const failedCall = (error: unknown, what: string): WriteOutcome => {
  console.error(what, error);
  return {
    verdict: { kind: "retry", delaySeconds: DEFAULT_RETRY_AFTER_SECONDS },
    detail: "written",
    httpStatus: null,
    graphql: null,
  };
};

/**
 * 書き込みの結果を D1 の github_writes に 1 行残す。書けなくても、写しの受け手は止めない（記録は要の道に入れない。ログに残すだけ）。
 * 本文・秘密の値は残さない。
 */
export async function recordWrite(
  env: Env,
  row: {
    issue: number;
    kind: "label" | "ready";
    seq?: number;
    pr?: number;
    sha?: string;
    result: WriteResult;
    httpStatus: number | null;
    graphql: GraphqlError | null;
    attempts: number;
    at: number;
  },
): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO github_writes
         (id, issue, kind, seq, pr, sha, result, http_status, graphql_error_type,
          graphql_error_message, attempts, at, repository)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        crypto.randomUUID(),
        row.issue,
        row.kind,
        row.seq ?? null,
        row.pr ?? null,
        row.sha ?? null,
        row.result,
        row.httpStatus,
        row.graphql?.type ?? null,
        row.graphql?.message ?? null,
        row.attempts,
        row.at,
        repositoryOf(env),
      )
      .run();
  } catch (error) {
    console.error("書き込みの結果を D1 に残せませんでした", row.kind, row.issue, error);
  }
}

export const REPOSITORY = /^[\w.-]+\/[\w.-]+$/u;

export const notConfigured = (): WriteOutcome => {
  console.error("GitHub の書き込みのトークンかリポジトリの名前が置かれていません");
  return { verdict: { kind: "fatal" }, detail: "written", httpStatus: null, graphql: null };
};
