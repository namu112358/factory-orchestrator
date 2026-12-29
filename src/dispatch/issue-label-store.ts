import { repositoryOf } from "../repository/repository.ts";
import { type LabelRunResult, type LabelSource, UNFINISHED } from "./core/issue-label.ts";

/** Issue のラベル付けの記録（D1 の issue_label_runs）。Issue の本文と AI の答えの全文は残さない */

export type LabelRun = { result: string; labels: string };
type LabelAt = { issue: number; now: number };

export const readLabelRun = (env: Env, issue: number): Promise<LabelRun | null> =>
  env.DB.prepare("SELECT result, labels FROM issue_label_runs WHERE repository = ? AND issue = ?")
    .bind(repositoryOf(env), issue)
    .first<LabelRun>();

const UNFINISHED_SQL = UNFINISHED.map((result) => `'${result}'`).join(", ");
const OPEN = `issue_label_runs.result IN (${UNFINISHED_SQL})`;

/** 呼ぶ前に残す（呼んでいる途中で落ちても、回数に入る）。もう選ばれていれば、残さずに false */
export async function takeCall(env: Env, at: LabelAt, model: string): Promise<boolean> {
  const { meta } = await env.DB.prepare(
    `INSERT INTO issue_label_runs (repository, issue, result, model, calls, called_at, updated_at)
     VALUES (?1, ?2, 'calling', ?3, 1, ?4, ?4)
     ON CONFLICT (repository, issue) DO UPDATE SET result = excluded.result,
       model = excluded.model, calls = calls + 1, called_at = excluded.called_at,
       updated_at = excluded.updated_at
     WHERE ${OPEN} AND issue_label_runs.labels = ''`,
  )
    .bind(repositoryOf(env), at.issue, model, at.now)
    .run();
  return meta.changes > 0;
}

type Note = {
  result: LabelRunResult;
  added?: readonly string[];
  httpStatus?: number | null;
};

/** 終わった記録は変えない。渡さなかった項目は、前の値のまま残す（HTTP の番号だけは、いつも最後の結果に合わせる） */
export async function noteLabelRun(env: Env, at: LabelAt, note: Note): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO issue_label_runs (repository, issue, result, added, http_status, updated_at)
     VALUES (?1, ?2, ?3, COALESCE(?4, ''), ?5, ?6)
     ON CONFLICT (repository, issue) DO UPDATE SET result = ?3, added = COALESCE(?4, added),
       http_status = ?5, updated_at = ?6
     WHERE ${OPEN}`,
  )
    .bind(
      repositoryOf(env),
      at.issue,
      note.result,
      note.added?.join(",") ?? null,
      note.httpStatus ?? null,
      at.now,
    )
    .run();
}

/** 聞いた結果。labels: 選んだもの（選べなければ無い）・model: 実際に答えたモデル（断られて、別のモデルが答えることがある） */
export type Asked = {
  result: LabelRunResult;
  labels?: string;
  source?: LabelSource;
  model?: string;
  keyTail?: string;
  httpStatus?: number | null;
};

/**
 * 聞いた結果を残す。Routine の答えと、重なった依頼の答えのうち、先に残した 1 つだけを使うために、もう選ばれているか、
 * 終わっていれば残さずに false
 */
export async function noteAsked(env: Env, at: LabelAt, asked: Asked): Promise<boolean> {
  const { meta } = await env.DB.prepare(
    `INSERT INTO issue_label_runs (repository, issue, result, labels, source, model, key_tail,
       http_status, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
     ON CONFLICT (repository, issue) DO UPDATE SET result = ?3, labels = ?4, source = ?5,
       model = CASE WHEN ?5 = 'routine' THEN NULL ELSE COALESCE(?6, model) END,
       key_tail = CASE WHEN ?5 = 'routine' THEN NULL ELSE COALESCE(?7, key_tail) END,
       http_status = ?8, updated_at = ?9
     WHERE ${OPEN} AND issue_label_runs.labels = ''`,
  )
    .bind(
      repositoryOf(env),
      at.issue,
      asked.result,
      asked.labels ?? "",
      asked.source ?? null,
      asked.model ?? null,
      asked.keyTail ?? null,
      asked.httpStatus ?? null,
      at.now,
    )
    .run();
  return meta.changes > 0;
}

/** 使わなかった答えのトークンも足す */
export async function addUsage(
  env: Env,
  issue: number,
  usage: { input: number; output: number },
): Promise<void> {
  await env.DB.prepare(
    `UPDATE issue_label_runs SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ?
     WHERE repository = ? AND issue = ?`,
  )
    .bind(usage.input, usage.output, repositoryOf(env), issue)
    .run();
}
