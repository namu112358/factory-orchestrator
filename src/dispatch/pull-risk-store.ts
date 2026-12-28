import { repositoryOf } from "../repository/repository.ts";
import type { RiskRunResult, Verdict } from "./core/pull-risk.ts";

/** PR の危なさの判定の記録（D1 の pull_risk_runs）。判定できた答えのほか、差分と誤りの文は残さない */

export type RiskAt = { pr: number; sha: string; now: number };

/** この commit の結果と、この PR で最後に決めた段 */
export async function readRiskRuns(
  env: Env,
  { pr, sha }: RiskAt,
): Promise<{ result: string | null; level: string | null }> {
  const row = await env.DB.prepare(
    `SELECT MAX(CASE WHEN sha = ?3 THEN result END) AS result,
       (SELECT level FROM pull_risk_runs WHERE repository = ?1 AND pr = ?2 AND level IS NOT NULL
        ORDER BY updated_at DESC LIMIT 1) AS level
     FROM pull_risk_runs WHERE repository = ?1 AND pr = ?2`,
  )
    .bind(repositoryOf(env), pr, sha)
    .first<{ result: string | null; level: string | null }>();
  return row ?? { result: null, level: null };
}

export type RiskUse = {
  model: string | null;
  keyTail: string | null;
  reads: number;
  input: number;
  output: number;
};

type Note = {
  result: RiskRunResult;
  verdict?: Verdict;
  used?: RiskUse | undefined;
  httpStatus?: number | null;
};

const NOT_ASKED: RiskUse = { model: null, keyTail: null, reads: 0, input: 0, output: 0 };

export async function noteRisk(env: Env, at: RiskAt, note: Note): Promise<void> {
  const { verdict, used = NOT_ASKED } = note;
  await env.DB.prepare(
    `INSERT OR REPLACE INTO pull_risk_runs (repository, pr, sha, result, level, source, reasons,
       model, key_tail, reads, input_tokens, output_tokens, http_status, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      repositoryOf(env),
      at.pr,
      at.sha,
      note.result,
      verdict?.level ?? null,
      verdict?.source ?? null,
      verdict === undefined ? null : JSON.stringify(verdict.reasons),
      used.model,
      used.keyTail,
      used.reads,
      used.input,
      used.output,
      note.httpStatus ?? null,
      at.now,
    )
    .run();
}
