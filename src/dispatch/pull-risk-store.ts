import { repositoryOf } from "../repository/repository.ts";
import type { RiskCaps } from "./core/pull-risk-caps.ts";
import {
  isSettled,
  KEPT_REASON,
  type RiskRunResult,
  UNSETTLED,
  type Verdict,
} from "./core/pull-risk.ts";

/** PR の危なさの判定の記録（D1 の pull_risk_runs）。判定できた答えのほか、差分と誤りの文は残さない */

/** started: この受け取りを始めた時刻 */
export type RiskAt = { pr: number; sha: string; started: number; now: number };

/** 重いほど大きい */
const weight = (level: string) =>
  `CASE ${level} WHEN 'critical' THEN 3 WHEN 'severe' THEN 2 WHEN 'moderate' THEN 1 ELSE 0 END`;

/** この commit の結果と、この PR で決めた段のうちいちばん重いもの */
export async function readRiskRuns(
  env: Env,
  { pr, sha }: RiskAt,
): Promise<{ result: string | null; level: string | null }> {
  const row = await env.DB.prepare(
    `SELECT MAX(CASE WHEN sha = ?3 THEN result END) AS result,
       (SELECT level FROM pull_risk_runs WHERE repository = ?1 AND pr = ?2 AND level IS NOT NULL
        ORDER BY ${weight("level")} DESC LIMIT 1) AS level
     FROM pull_risk_runs WHERE repository = ?1 AND pr = ?2`,
  )
    .bind(repositoryOf(env), pr, sha)
    .first<{ result: string | null; level: string | null }>();
  return row ?? { result: null, level: null };
}

/** 途中のまま判定をやめた commit。聞いた回数を上限の数えから落とさないよう、行は消さない */
export async function leaveUnfinished(env: Env, { pr, sha, now }: RiskAt): Promise<void> {
  await env.DB.prepare(
    `UPDATE pull_risk_runs SET result = 'moved-on', updated_at = ?
     WHERE repository = ? AND pr = ? AND sha = ? AND result IN ('calling', 'retry', 'waiting')`,
  )
    .bind(now, repositoryOf(env), pr, sha)
    .run();
}

const UNSETTLED_SQL = UNSETTLED.map((result) => `'${result}'`).join(", ");

const DAY_RUNS = "(SELECT COALESCE(SUM(runs), 0) FROM pull_risk_runs WHERE ran_at >= ?1)";
const DAY_COST = "(SELECT COALESCE(SUM(cost_micros), 0) FROM pull_risk_runs WHERE ran_at >= ?1)";
const PULL_RUNS =
  "(SELECT COALESCE(SUM(runs), 0) FROM pull_risk_runs WHERE repository = ?2 AND pr = ?3)";

/**
 * 判定が重なっても上限を超えないよう、数えるのと 1 回分を取るのを 1 つの文でする。日をまたいで聞き直した commit は、前の日の分も
 * 今日に数える（多めに数える側）
 */
const TAKE = `INSERT INTO pull_risk_runs
    (repository, pr, sha, result, runs, ran_at, asked_at, updated_at, cost_micros)
  SELECT ?2, ?3, ?4, 'calling', 1, ?5, ?6, ?5, ?9
  WHERE ${DAY_RUNS} < ?7 AND ${PULL_RUNS} < ?8 AND ${DAY_COST} + ?9 <= ?10
  ON CONFLICT (repository, pr, sha) DO UPDATE SET result = 'calling', runs = runs + 1,
    ran_at = excluded.ran_at, updated_at = excluded.updated_at,
    cost_micros = cost_micros + excluded.cost_micros
  WHERE pull_risk_runs.result IN (${UNSETTLED_SQL})`;

/**
 * Claude に 1 回聞く分を取る。取れなければ false で、上限に達したならその理由を残す（待つ間に同じ commit の判定が済んだなら残さない）。
 * reserved: 取り置く費用。聞き終わったら settleCost で、かかった額に直す。dayStart: 1 日の数え始め
 */
export async function takeRun(
  env: Env,
  at: RiskAt,
  { caps, reserved, dayStart }: { caps: RiskCaps; reserved: number; dayStart: number },
): Promise<boolean> {
  const { perDay, perPull, costPerDay } = caps;
  const repository = repositoryOf(env);
  const { meta } = await env.DB.prepare(TAKE)
    .bind(
      dayStart,
      repository,
      at.pr,
      at.sha,
      at.now,
      at.started,
      perDay,
      perPull,
      reserved,
      costPerDay,
    )
    .run();
  if (meta.changes > 0) return true;
  const now = await env.DB.prepare(
    `SELECT MAX(CASE WHEN sha = ?3 THEN result END) AS result, COALESCE(SUM(runs), 0) AS runs
     FROM pull_risk_runs WHERE repository = ?1 AND pr = ?2`,
  )
    .bind(repository, at.pr, at.sha)
    .first<{ result: string | null; runs: number }>();
  if (!isSettled(now?.result ?? null))
    await noteRisk(env, at, { result: (now?.runs ?? 0) >= perPull ? "pull-cap" : "daily-cap" });
  return false;
}

/** 取り置いた費用を、かかった額に直す。書けなくても答えは使う（多めに数えたまま残る） */
export async function settleCost(env: Env, { pr, sha }: RiskAt, change: number): Promise<void> {
  try {
    await env.DB.prepare(
      `UPDATE pull_risk_runs SET cost_micros = cost_micros + ?
       WHERE repository = ? AND pr = ? AND sha = ?`,
    )
      .bind(change, repositoryOf(env), pr, sha)
      .run();
  } catch (error) {
    console.error("PR の危なさの判定の費用を D1 に書けませんでした", pr, error);
  }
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

/** 同じ commit の依頼が重なっても、済んだ判定を、途中・失敗・軽い段で消さない */
const WRITE = `INSERT INTO pull_risk_runs (repository, pr, sha, result, level, source, reasons,
    model, key_tail, reads, input_tokens, output_tokens, http_status, asked_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (repository, pr, sha) DO UPDATE SET result = excluded.result, level = excluded.level,
    source = excluded.source, reasons = excluded.reasons, model = excluded.model,
    key_tail = excluded.key_tail, reads = excluded.reads, input_tokens = excluded.input_tokens,
    output_tokens = excluded.output_tokens, http_status = excluded.http_status,
    updated_at = excluded.updated_at
  WHERE pull_risk_runs.result IN (${UNSETTLED_SQL})
    OR (excluded.result = 'judged' AND (pull_risk_runs.result <> 'judged'
      OR ${weight("excluded.level")} > ${weight("pull_risk_runs.level")}))`;

/**
 * 続けて push すると判定が重なり、終わる順も入れ替わるので、書くたびに、先の commit の重い段を後の commit に当てる。
 * 先の答えを待つ間に上限に達した commit にも当てる
 */
const KEEP = `UPDATE pull_risk_runs AS later
  SET result = 'judged', source = 'kept', reasons = ?3, level = (
    SELECT level FROM pull_risk_runs AS earlier
    WHERE earlier.repository = ?1 AND earlier.pr = ?2 AND earlier.asked_at < later.asked_at
      AND level IS NOT NULL
    ORDER BY ${weight("level")} DESC LIMIT 1)
  WHERE repository = ?1 AND pr = ?2 AND (level IS NOT NULL OR result IN ('daily-cap', 'pull-cap')) AND EXISTS (
    SELECT 1 FROM pull_risk_runs AS earlier
    WHERE earlier.repository = ?1 AND earlier.pr = ?2 AND earlier.asked_at < later.asked_at
      AND earlier.level IN ('critical', 'severe')
      AND ${weight("earlier.level")} > ${weight("later.level")})`;

export async function noteRisk(env: Env, at: RiskAt, note: Note): Promise<void> {
  const { verdict, used = NOT_ASKED } = note;
  const repository = repositoryOf(env);
  await env.DB.batch([
    env.DB.prepare(WRITE).bind(
      repository,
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
      at.started,
      at.now,
    ),
    env.DB.prepare(KEEP).bind(repository, at.pr, JSON.stringify([KEPT_REASON])),
  ]);
}
