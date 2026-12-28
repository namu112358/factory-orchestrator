import { type RecordStatement } from "../director/contract.ts";
import {
  githubRecord,
  type ignoredReason,
  type IssueTurnEvent,
  type PermissionCheck,
  type taskLabels,
} from "../github/core/github.ts";
import {
  type CheckFact,
  checkResultStatement,
  eventDiffSize,
  eventSha,
  type PrFact,
} from "../github/core/pulls.ts";
import { repositoryOf } from "../repository/repository.ts";
import { directorOf } from "../repository/scope.ts";
import { prepareRecord } from "./forward.ts";

export type OpenedEvent = { env: Env; delivery: string; event: string; payload: unknown };

export type EventReading = {
  ignored: ReturnType<typeof ignoredReason>;
  fact: PrFact | null;
  task: ReturnType<typeof taskLabels>;
  turn: IssueTurnEvent | null;
  /** 見直しが読まないチェック。オーケストレーターへ渡さず、記録を受け口で書く（core/checks.ts） */
  direct: CheckFact | null;
};

/** D1 に書く記録。重複かどうかを batch の 1 つめの結果で決めるので、`github_events` の行を先頭に置く */
export function eventRecords(
  { env, delivery, event, payload }: OpenedEvent,
  receivedAt: number,
  { ignored, fact, task, direct }: EventReading,
): RecordStatement[] {
  const repository = repositoryOf(env);
  const r = githubRecord(event, payload);
  const diff = eventDiffSize(event, payload);
  const records: RecordStatement[] = [
    {
      sql: `INSERT INTO github_events
         (delivery_id, event, action, issue, pr, label, check_name, check_conclusion,
          review_state, merged, sender, ignored, received_at,
          sha, additions, deletions, changed_files, fact, repository)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (delivery_id) DO NOTHING`,
      params: [
        delivery,
        r.event,
        r.action,
        r.issue,
        r.pr,
        r.label,
        r.checkName,
        r.checkConclusion,
        r.reviewState,
        r.merged === null ? null : Number(r.merged),
        r.sender,
        ignored,
        receivedAt,
        eventSha(event, payload),
        diff.additions,
        diff.deletions,
        diff.changedFiles,
        fact === null ? null : JSON.stringify(fact),
        repository,
      ],
    },
  ];
  if (task) {
    records.push({
      sql: `INSERT INTO tasks (delivery_id, issue, type, risk, difficulty, received_at, repository)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (delivery_id) DO NOTHING`,
      params: [delivery, task.issue, task.type, task.risk, task.difficulty, receivedAt, repository],
    });
  }
  if (direct) records.push(checkResultStatement(repository, direct));
  return records;
}

/** 記録を D1 に書く。書けなければオーケストレーターの送り待ちに積み、それもできなければ null */
export async function saveRecords(
  env: Env,
  delivery: string,
  records: RecordStatement[],
  check: PermissionCheck | null,
): Promise<{ duplicate: boolean; deferred: boolean } | null> {
  try {
    const [inserted] = await env.DB.batch(records.map((x) => prepareRecord(env.DB, x)));
    const duplicate = inserted.meta.changes === 0;
    if (check !== null && !duplicate) await writePermissionCheck(env, delivery, check);
    return { duplicate, deferred: false };
  } catch (error) {
    console.error("出来事の記録を D1 に書けないので、送り待ちに積みます", delivery, error);
  }
  const deferred = check === null ? records : [...records, permissionRecord(delivery, check)];
  try {
    await directorOf(env).defer(deferred);
  } catch (error) {
    console.error("出来事の記録を D1 にも送り待ちにも残せませんでした", delivery, error);
    return null;
  }
  return { duplicate: false, deferred: true };
}

/**
 * 権限を聞いた結果を github_events.permission_check に書く（migrations/0020_reviewer_permission.sql）。
 * 出来事の行とは別に書き、書けなくても（マイグレーションを当てる前の D1 など）受け口は落とさない
 */
async function writePermissionCheck(
  env: Env,
  delivery: string,
  check: PermissionCheck,
): Promise<void> {
  const record = permissionRecord(delivery, check);
  try {
    await env.DB.prepare(record.sql)
      .bind(...record.params)
      .run();
  } catch (error) {
    console.warn("権限を聞いた結果を D1 に書けませんでした", delivery, check, error);
  }
}

function permissionRecord(delivery: string, check: PermissionCheck): RecordStatement {
  return {
    sql: "UPDATE github_events SET permission_check = ? WHERE delivery_id = ?",
    params: [check, delivery],
  };
}
