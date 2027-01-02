import type { IssueSnapshot } from "../flow/core/issue-snapshot.ts";
import type { Action } from "../flow/core/types.ts";
import {
  type OutboxRecord,
  planReviewStatement,
  pullStatement,
  type RecordOf,
  type RunPatch,
  runStatement,
} from "./records.ts";

/** director_actions に入れない「すること」（type の CHECK に無い） */
const UNRECORDED_ACTIONS: ReadonlySet<Action["type"]> = new Set([
  "comment",
  "update-branch",
  "assign",
]);

/** 記録の表の文に、回の行（runs）を書き直す文を足す */
export function recordStatements(
  db: D1Database,
  repository: string,
  record: OutboxRecord,
  shadow: boolean,
): D1PreparedStatement[] {
  if (record.kind === "d1") {
    return record.statements.map((s) => db.prepare(s.sql).bind(...s.params));
  }
  const patch = runPatch(record);
  const target = { db, repository };
  return [
    statement(target, record, shadow),
    record.kind === "done" ? pairStatement(target, record) : null,
    patch ? runStatement(db, repository, patch) : null,
  ].filter((s) => s !== null);
}

type Target = { db: D1Database; repository: string };

type StatementOf<R> = (t: Target, record: R, shadow: boolean) => D1PreparedStatement | null;

const none = (): null => null;

const pull = (t: Target, record: RecordOf<"pull" | "revision" | "check" | "review">) =>
  pullStatement(t.db, t.repository, record);

const STATEMENTS: { [K in OutboxRecord["kind"]]: StatementOf<RecordOf<K>> } = {
  // 受け口の文は recordStatements が書く
  d1: none,
  // 回の終わり（期限切れ・起動の失敗・止めた）は、runs だけに書く（runPatch）
  "run-end": none,
  "plan-review": (t, record) => planReviewStatement(t.db, t.repository, record),
  "plan-stopped": (t, record) => snapshotStatement(t, "stoppedUntil", record.until),
  "account-rests": (t, record) => snapshotStatement(t, "accountRests", record.rests),
  "fire-again": none,
  pull,
  revision: pull,
  check: pull,
  review: pull,
  notice: noticeStatement,
  "rest-notice": restNoticeStatement,
  "approval-enter": approvalEnterStatement,
  "approval-leave": approvalLeaveStatement,
  "fire-attempt": fireAttemptStatement,
  claim: claimStatement,
  done: doneStatement,
  // 起動の依頼の終わりの形は、runs だけに書く（routine_fires には書かない）
  fire: none,
  transition: transitionStatement,
  action: actionStatement,
};

function statement(t: Target, record: OutboxRecord, shadow: boolean): D1PreparedStatement | null {
  // 前の決まりの記録（echo・stale）が送り待ちに残っていても、書かずに捨てる
  if (!Object.hasOwn(STATEMENTS, record.kind)) return null;
  const build = STATEMENTS[record.kind] as StatementOf<OutboxRecord>;
  return build(t, record, shadow);
}

/** 毎時の控えの 1 項目だけを書き直す。控えがまだ無ければ書かない（一覧の無い行を作ると、画面が「読み取った」と読む） */
function snapshotStatement<K extends "stoppedUntil" | "accountRests">(
  { db, repository }: Target,
  key: K,
  value: IssueSnapshot[K],
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE issue_snapshots SET snapshot = json_set(snapshot, ?, json(?))
       WHERE repository = ?`,
    )
    .bind(`$.${key}`, JSON.stringify(value), repository);
}

function noticeStatement(
  { db, repository }: Target,
  record: RecordOf<"notice">,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO slack_notices (repository, id, kind, issue, reason, result, detail, at)
       VALUES (?, ?, 'dm', ?, ?, 'skipped', 'not-live', ?)
       ON CONFLICT (repository, id) DO NOTHING`,
    )
    .bind(repository, record.id, record.issue, record.reason, record.at);
}

function restNoticeStatement(
  { db, repository }: Target,
  record: RecordOf<"rest-notice">,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO slack_notices (repository, id, kind, issue, reason, result, detail, at)
       VALUES (?, ?, 'rest', NULL, NULL, 'skipped', 'not-live', ?)
       ON CONFLICT (repository, id) DO NOTHING`,
    )
    .bind(repository, record.id, record.at);
}

function approvalEnterStatement(
  { db, repository }: Target,
  record: RecordOf<"approval-enter">,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO approval_waits
         (repository, id, issue, pr, sha, from_turn, entered_reason, entered_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
    )
    .bind(
      repository,
      record.id,
      record.issue,
      record.pr,
      record.sha,
      record.from,
      record.reason,
      record.at,
    );
}

function approvalLeaveStatement(
  { db }: Target,
  record: RecordOf<"approval-leave">,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE approval_waits SET left_at = ?, left_reason = ?, left_turn = ?
       WHERE id = ? AND left_at IS NULL`,
    )
    .bind(record.at, record.reason, record.to, record.id);
}

function fireAttemptStatement(
  { db, repository }: Target,
  record: RecordOf<"fire-attempt">,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO routine_fire_attempts
         (repository, id, issue, run, job, result, http_status, retry_after_seconds, session_id,
          called_at, port, detail, rate_limit_headers, rate_limit_remaining, rate_limit_reset_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         result = excluded.result, http_status = excluded.http_status,
         retry_after_seconds = excluded.retry_after_seconds, session_id = excluded.session_id,
         called_at = excluded.called_at, port = COALESCE(excluded.port, routine_fire_attempts.port),
         detail = COALESCE(excluded.detail, routine_fire_attempts.detail),
         rate_limit_headers = COALESCE(excluded.rate_limit_headers, routine_fire_attempts.rate_limit_headers),
         rate_limit_remaining = COALESCE(excluded.rate_limit_remaining, routine_fire_attempts.rate_limit_remaining),
         rate_limit_reset_at = COALESCE(excluded.rate_limit_reset_at, routine_fire_attempts.rate_limit_reset_at)
       WHERE excluded.result IS NOT NULL`,
    )
    .bind(
      repository,
      record.id,
      record.issue,
      record.run,
      record.job,
      record.result,
      record.httpStatus,
      record.retryAfterSeconds,
      record.sessionId,
      record.at,
      record.port ?? null,
      record.detail ?? null,
      record.rateLimitHeaders ?? null,
      record.rateLimitRemaining ?? null,
      record.rateLimitResetAt ?? null,
    );
}

function claimStatement(
  { db, repository }: Target,
  record: RecordOf<"claim">,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO routine_claims (repository, id, issue, run, job, claimed, session_id, paste, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
    )
    .bind(
      repository,
      record.id,
      record.issue,
      record.run,
      record.job,
      record.claimed ? 1 : 0,
      record.sessionId ?? null,
      record.paste ?? null,
      record.at,
    );
}

function doneStatement({ db, repository }: Target, record: RecordOf<"done">): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO routine_dones
         (repository, id, issue, run, outcome, result, received_at,
          prereview_rounds, prereview_rejections, prereview_result, prereview_blocking)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
    )
    .bind(
      repository,
      record.id,
      record.issue,
      record.run,
      record.outcome,
      record.result,
      record.at,
      record.prereview?.rounds ?? null,
      record.prereview?.rejections ?? null,
      record.prereview?.result ?? null,
      record.prereview?.blocking ?? null,
    );
}

/** 受けた終わりだけを残す。呼び直し・断った `/done` も、新しい id の記録として積まれるため */
function pairStatement(
  { db, repository }: Target,
  { issue, run, result, pair, at }: RecordOf<"done">,
): D1PreparedStatement | null {
  if (pair === undefined || result !== "accepted") return null;
  return db
    .prepare(
      `INSERT INTO pair_runs (repository, issue, run, result, reason, minutes, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (repository, issue, run) DO NOTHING`,
    )
    .bind(repository, issue, run, pair.result, pair.reason ?? null, pair.minutes ?? null, at);
}

function transitionStatement(
  { db, repository }: Target,
  record: RecordOf<"transition">,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO turn_transitions
         (repository, id, issue, from_turn, to_turn, reason, run, delivery_id, at, processed_at, work)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
    )
    .bind(
      repository,
      record.id,
      record.issue,
      record.from,
      record.to,
      record.reason,
      record.run,
      record.deliveryId,
      record.at,
      record.processedAt ?? null,
      record.work ?? "implement",
    );
}

function actionStatement(
  { db, repository }: Target,
  record: RecordOf<"action">,
  shadow: boolean,
): D1PreparedStatement | null {
  // コメント・土台の取り込みの書き込みは director_actions に入れない（type の CHECK に無い。見直しの記録の
  // actions に残る）。担当者の付け替えも入れない（見直しで決めないので、残るのは受け手のログだけ）
  if (UNRECORDED_ACTIONS.has(record.action.type)) return null;
  const a = record.action;
  return db
    .prepare(
      `INSERT INTO director_actions
       (repository, id, issue, type, run, job, label_add, label_remove, pr, sha, shadow, reason,
        delivery_id, at, processed_at, owner)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO NOTHING`,
    )
    .bind(
      repository,
      record.id,
      a.issue,
      a.type,
      a.type === "fire" ? a.run : null,
      a.type === "fire" ? a.job : null,
      a.type === "label" ? JSON.stringify(a.add) : null,
      a.type === "label" ? JSON.stringify(a.remove) : null,
      a.type === "ready" ? a.pr : null,
      a.type === "ready" ? a.sha : null,
      shadow ? 1 : 0,
      record.reason,
      record.deliveryId,
      record.at,
      record.processedAt ?? null,
      record.owner ?? null,
    );
}

/**
 * 記録から、回の行に書く値を決める。回に関わらない記録は null。
 * 起動の依頼（影の間のものも）・起動の依頼の終わりの形（起動した・あきらめた）・取れた /claim・受けた /done・回の終わり
 * （期限切れ・起動の失敗・止めた。見直しが決めた run-end）。
 */
function runPatch(record: OutboxRecord): RunPatch | null {
  // 前の決まりの記録（echo・stale）は、回の行にも書かない
  if (!Object.hasOwn(RUN_PATCHES, record.kind)) return null;
  return (RUN_PATCHES[record.kind] as (record: OutboxRecord) => RunPatch | null)(record);
}

const noRunPatch = (): null => null;

const RUN_PATCHES: { [K in OutboxRecord["kind"]]: (record: RecordOf<K>) => RunPatch | null } = {
  action: actionRunPatch,
  fire: fireRunPatch,
  "run-end": (record) => ({
    issue: record.issue,
    run: record.run,
    endedAt: record.at,
    endKind: record.end,
  }),
  claim: (record) => {
    if (!record.claimed) return null;
    return { issue: record.issue, run: record.run, job: record.job, claimedAt: record.at };
  },
  done: (record) => {
    if (record.result !== "accepted") return null;
    return {
      issue: record.issue,
      run: record.run,
      endedAt: record.at,
      endKind: "done",
      outcome: record.outcome,
    };
  },
  "account-rests": noRunPatch,
  "approval-enter": noRunPatch,
  "approval-leave": noRunPatch,
  check: noRunPatch,
  d1: noRunPatch,
  "fire-again": noRunPatch,
  "fire-attempt": noRunPatch,
  notice: noRunPatch,
  "plan-review": noRunPatch,
  "plan-stopped": noRunPatch,
  pull: noRunPatch,
  "rest-notice": noRunPatch,
  review: noRunPatch,
  revision: noRunPatch,
  transition: noRunPatch,
};

function actionRunPatch(record: RecordOf<"action">): RunPatch | null {
  const a = record.action;
  if (a.type !== "fire") return null;
  return {
    issue: a.issue,
    run: a.run,
    job: a.job,
    requestedAt: record.processedAt ?? record.at,
    ...(record.owner ? { owner: record.owner } : {}),
  };
}

function fireRunPatch(record: RecordOf<"fire">): RunPatch {
  return {
    issue: record.issue,
    run: record.run,
    job: record.job,
    ...(record.status === "fired"
      ? { firedAt: record.firedAt ?? record.at, sessionId: record.sessionId }
      : {}),
    ...(record.countFailures === false ? {} : { fireFailures: record.failures }),
  };
}
