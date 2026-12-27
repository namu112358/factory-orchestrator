import { repositoryOf } from "../repository/repository.ts";
import type { LabelRunResult } from "./core/issue-label.ts";

/** Issue のラベル付けの記録（D1 の issue_label_runs）。Issue の本文と AI の答えの全文は残さない */

const DAY_MS = 24 * 60 * 60 * 1000;

type LabelRun = { result: string; labels: string };

export const readLabelRun = (env: Env, issue: number): Promise<LabelRun | null> =>
  env.DB.prepare("SELECT result, labels FROM issue_label_runs WHERE repository = ? AND issue = ?")
    .bind(repositoryOf(env), issue)
    .first<LabelRun>();

/**
 * Claude API を呼ぶ前に、呼ぶ回数を 1 つ取る。24 時間の上限に達していれば false。
 * 数えることと足すことを 1 つの文にして、並んで動く受け手が上限を超えないようにする
 */
export async function takeCall(
  env: Env,
  at: { issue: number; now: number },
  { model, dailyLimit }: { model: string; dailyLimit: number },
): Promise<boolean> {
  const done = await env.DB.prepare(
    `INSERT INTO issue_label_runs (repository, issue, result, model, calls, called_at, updated_at)
     SELECT ?1, ?2, 'calling', ?3, 1, ?4, ?4
     WHERE (SELECT COALESCE(SUM(calls), 0) FROM issue_label_runs
             WHERE repository = ?1 AND called_at > ?5) < ?6
     ON CONFLICT (repository, issue) DO UPDATE SET result = excluded.result,
       model = excluded.model, calls = calls + 1, called_at = excluded.called_at,
       updated_at = excluded.updated_at`,
  )
    .bind(repositoryOf(env), at.issue, model, at.now, at.now - DAY_MS, dailyLimit)
    .run();
  return done.meta.changes > 0;
}

type Note = {
  result: LabelRunResult;
  labels?: string;
  added?: readonly string[];
  /** 実際に答えたモデル（断られて、別のモデルが答えることがある） */
  model?: string;
  /** 答えたキーの末尾 */
  keyTail?: string;
  usage?: { input: number; output: number };
  httpStatus?: number | null;
};

/** 渡さなかった項目は、前の値のまま残す（HTTP の番号だけは、いつも最後の結果に合わせる） */
export async function noteLabelRun(
  env: Env,
  at: { issue: number; now: number },
  note: Note,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO issue_label_runs (repository, issue, result, labels, added, model, input_tokens,
       output_tokens, http_status, updated_at, key_tail)
     VALUES (?1, ?2, ?3, COALESCE(?4, ''), COALESCE(?5, ''), ?6, ?7, ?8, ?9, ?10, ?11)
     ON CONFLICT (repository, issue) DO UPDATE SET result = ?3, labels = COALESCE(?4, labels),
       added = COALESCE(?5, added), model = COALESCE(?6, model),
       input_tokens = input_tokens + ?7, output_tokens = output_tokens + ?8,
       http_status = ?9, updated_at = ?10, key_tail = COALESCE(?11, key_tail)`,
  )
    .bind(
      repositoryOf(env),
      at.issue,
      note.result,
      note.labels ?? null,
      note.added?.join(",") ?? null,
      note.model ?? null,
      note.usage?.input ?? 0,
      note.usage?.output ?? 0,
      note.httpStatus ?? null,
      at.now,
      note.keyTail ?? null,
    )
    .run();
}
