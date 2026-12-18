import type { RunEndKind } from "../d1/core/runs.ts";
import type { PreReview } from "../dispatch/core/prereview.ts";
import type { Action, DoneOutcome, HumanReason, Job, Turn, Work } from "../flow/core/types.ts";
import type { CheckFact, PullFact, ReviewFact } from "../github/core/pulls.ts";
import type { RecordStatement } from "./contract.ts";
import type { PlanReviewRecord, RunEndRecord } from "./plan.ts";

/** 番の移り・することを D1 に書くまで、指揮の中に溜めておく記録 */
export type OutboxRecord =
  /** 受け口が D1 に書けなかった記録（文をそのまま後で書く） */
  | { kind: "d1"; statements: RecordStatement[]; at: number }
  /** D1 の plan_shadow に engine = plan で書く */
  | PlanReviewRecord
  /** plan の回の終わり（期限切れ・起動の失敗・止めた。D1 の runs だけに書く） */
  | RunEndRecord
  | {
      kind: "transition";
      id: string;
      issue: number;
      from: Turn;
      to: Turn;
      reason: string;
      run: number;
      deliveryId: string | null;
      at: number;
      /** 指揮が処理した時刻（指揮の時計）。at は出来事の時刻なので、処理した順と食い違うことがある */
      processedAt?: number;
      /** 移った後の次の仕事（無い古い記録は implement として扱う） */
      work?: Work;
    }
  | {
      kind: "action";
      id: string;
      action: Action;
      reason: string;
      deliveryId: string | null;
      at: number;
      processedAt?: number;
      /** 判定した時に影だったか（無い古い記録は影として扱い、送らない） */
      shadow?: boolean;
      /** 起動の依頼の回の持ち主（分からない・起動でなければ無い） */
      owner?: string | null;
    }
  | {
      kind: "fire";
      issue: number;
      run: number;
      job: Job;
      status: "fired" | "failed";
      sessionId: string | null;
      failures: number;
      at: number;
      /** 起動したときの、/fire を呼んだ時刻（D1 の runs.fired_at。無い古い記録は at） */
      firedAt?: number;
      /** false: 起動の失敗の数を runs に書かない（あきらめたが、その回をもう待っていなかった。無ければ書く） */
      countFailures?: boolean;
    }
  | {
      /**
       * `/fire` を 1 回呼んだ（やり直しも 1 回ずつ）。呼ぶ前に result を null で書き、結果を受けたら同じ id の行に書く。
       * 結果が届かなかった（受け手が落ちた）試みは、null のまま残る。
       * at は、呼ぶ前は始めてよいと決めた時刻、結果を受けたら受け手が /fire を呼んだ時刻（D1 の called_at を書き直す。
       * runs.fired_at と queries/rebuild-runs.sql の fired_at が同じ値になるように）
       */
      kind: "fire-attempt";
      id: string;
      issue: number;
      run: number;
      job: Job;
      result: "fired" | "rate-limited" | "error" | "fatal" | "dropped-shadow" | null;
      httpStatus: number | null;
      retryAfterSeconds: number | null;
      sessionId: string | null;
      at: number;
      /** 呼んだ起動の口の名前（無い古い記録・口が決まらなかった試みは無い） */
      port?: string | null;
      /** 呼ばずに決めた結果の理由（no-routine: 回の持ち主の口も既定の口も無い） */
      detail?: "no-routine";
      /**
       * 答えの上限に関わるヘッダー（許可リストに合ったものの JSON）・残りの回数・上限が戻る時刻（ミリ秒）。
       * 応答を受けなかった試み・無い古い記録は無い（D1 は NULL）
       */
      rateLimitHeaders?: string | null;
      rateLimitRemaining?: number | null;
      rateLimitResetAt?: number | null;
    }
  | {
      /** `/claim` を受けた（取れなかった呼び出しも残す） */
      kind: "claim";
      id: string;
      issue: number;
      run: number;
      job: Job | null;
      claimed: boolean;
      /** 呼んだセッションが名乗った ID（無ければ null） */
      sessionId?: string | null;
      at: number;
    }
  | {
      /** 合言葉が合った `/done` を受けた */
      kind: "done";
      id: string;
      issue: number;
      run: number;
      outcome: DoneOutcome;
      result: "accepted" | "duplicate" | "stale" | "conflict" | "mismatch";
      /** push の前のレビューの結果（形の合う項目だけ。無ければ持たない） */
      prereview?: PreReview;
      at: number;
    }
  | {
      /** PR の今の姿（D1 の pull_requests。updated_at が新しいときだけ書き直す） */
      kind: "pull";
      fact: PullFact;
    }
  | {
      /** PR の版（D1 の pr_revisions。差分の大きさは、分かったときに埋める） */
      kind: "revision";
      pr: number;
      sha: string;
      seq: number;
      issue: number | null;
      run: number | null;
      additions: number | null;
      deletions: number | null;
      changedFiles: number | null;
      firstSeenAt: number;
    }
  | {
      /** 終わったチェック（D1 の check_results。足すだけ） */
      kind: "check";
      fact: CheckFact;
    }
  | {
      /** 出したレビュー（D1 の reviews。足すだけ） */
      kind: "review";
      fact: ReviewFact;
    }
  | {
      /**
       * 影の間に人の番に入った Issue の、送らなかった知らせ（D1 の slack_notices に skipped で残す）。
       * live のときは積まない（知らせは human_entries から送り、結果はキューの受け手が残す）
       */
      kind: "notice";
      id: string;
      issue: number;
      reason: HumanReason;
      at: number;
    }
  | {
      /**
       * 影の間に、持ち主の口のアカウントがどれも休みになった、送らなかった知らせ（D1 の slack_notices に
       * kind rest・issue NULL・skipped で残す）。live のときは積まない（知らせは rest_notices から送り、結果はキューの受け手が残す）
       */
      kind: "rest-notice";
      id: string;
      at: number;
    }
  | {
      /**
       * Approve 待ちに入った（D1 の approval_waits に 1 行を作る）。from: 入る前の番（outside か、期限切れの人の番から戻した human）。
       * at は出来事の時刻（期限は持たないので、待ち時間は出来事の時刻どうしで数える）
       */
      kind: "approval-enter";
      id: string;
      issue: number;
      pr: number | null;
      sha: string | null;
      from: Turn;
      reason: string;
      at: number;
    }
  | {
      /** Approve 待ちを出た（D1 の approval_waits の同じ行に、出た時刻・理由・出た先の番を書く） */
      kind: "approval-leave";
      id: string;
      to: Turn;
      reason: string;
      at: number;
    };

export type RecordOf<K extends OutboxRecord["kind"]> = Extract<OutboxRecord, { kind: K }>;

/**
 * PR・PR の版・チェック・レビューの記録を D1 に書く文。どれも、同じ記録を 2 回書いても行は 1 つ。
 * 行はリポジトリごと。テストが、2 つのリポジトリの同じ番号を書いて確かめる
 */
export function pullStatement(
  db: D1Database,
  repository: string,
  record: RecordOf<"pull" | "revision" | "check" | "review">,
): D1PreparedStatement {
  switch (record.kind) {
    case "pull": {
      return pullRowStatement(db, repository, record);
    }
    case "revision": {
      return revisionStatement(db, repository, record);
    }
    case "check": {
      return checkStatement(db, repository, record);
    }
    case "review": {
      return reviewStatement(db, repository, record);
    }
  }
}

function pullRowStatement(
  db: D1Database,
  repository: string,
  record: RecordOf<"pull">,
): D1PreparedStatement {
  const f = record.fact;
  // 今の姿は、updated_at が前より新しい（か同じ）出来事だけで書き直す。作った時刻・最初に Ready になった時刻は、早いほうを残す
  return db
    .prepare(
      `INSERT INTO pull_requests
           (repository, pr, issue, head_ref, author, opened_at, ready_at, merged_at, closed_at, merge_sha,
            updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repository, pr) DO UPDATE SET
           ready_at = CASE
             WHEN pull_requests.ready_at IS NULL THEN excluded.ready_at
             WHEN excluded.ready_at IS NULL THEN pull_requests.ready_at
             ELSE MIN(pull_requests.ready_at, excluded.ready_at) END,
           issue = CASE WHEN fresh THEN COALESCE(excluded.issue, pull_requests.issue) ELSE pull_requests.issue END,
           head_ref = CASE WHEN fresh THEN excluded.head_ref ELSE pull_requests.head_ref END,
           author = CASE WHEN fresh THEN COALESCE(excluded.author, pull_requests.author) ELSE pull_requests.author END,
           opened_at = CASE
             WHEN pull_requests.opened_at IS NULL THEN excluded.opened_at
             WHEN excluded.opened_at IS NULL THEN pull_requests.opened_at
             ELSE MIN(pull_requests.opened_at, excluded.opened_at) END,
           merged_at = CASE WHEN fresh THEN excluded.merged_at ELSE pull_requests.merged_at END,
           closed_at = CASE WHEN fresh THEN excluded.closed_at ELSE pull_requests.closed_at END,
           merge_sha = CASE WHEN fresh THEN excluded.merge_sha ELSE pull_requests.merge_sha END,
           updated_at = CASE WHEN fresh THEN excluded.updated_at ELSE pull_requests.updated_at END`.replaceAll(
        "fresh",
        "(pull_requests.updated_at IS NULL OR excluded.updated_at >= pull_requests.updated_at)",
      ),
    )
    .bind(
      repository,
      f.pr,
      f.issue,
      f.headRef,
      f.author,
      f.openedAt,
      f.readyAt,
      f.mergedAt,
      f.closedAt,
      f.mergeSha,
      f.updatedAt,
    );
}

function revisionStatement(
  db: D1Database,
  repository: string,
  record: RecordOf<"revision">,
): D1PreparedStatement {
  // seq・run・最初に見た時刻は、指揮が 1 度だけ決めたもの。差分の大きさは、分かったときに埋める（後の出来事の値で書き直す）
  return db
    .prepare(
      `INSERT INTO pr_revisions
           (repository, pr, sha, seq, issue, run, additions, deletions, changed_files, first_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (repository, pr, sha) DO UPDATE SET
           issue = COALESCE(pr_revisions.issue, excluded.issue),
           additions = COALESCE(excluded.additions, pr_revisions.additions),
           deletions = COALESCE(excluded.deletions, pr_revisions.deletions),
           changed_files = COALESCE(excluded.changed_files, pr_revisions.changed_files)`,
    )
    .bind(
      repository,
      record.pr,
      record.sha,
      record.seq,
      record.issue,
      record.run,
      record.additions,
      record.deletions,
      record.changedFiles,
      record.firstSeenAt,
    );
}

function checkStatement(
  db: D1Database,
  repository: string,
  record: RecordOf<"check">,
): D1PreparedStatement {
  const f = record.fact;
  return db
    .prepare(
      `INSERT INTO check_results
           (repository, id, pr, sha, name, app_slug, conclusion, started_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
    )
    .bind(
      repository,
      f.id,
      f.pr,
      f.sha,
      f.name,
      f.appSlug,
      f.conclusion,
      f.startedAt,
      f.completedAt,
    );
}

function reviewStatement(
  db: D1Database,
  repository: string,
  record: RecordOf<"review">,
): D1PreparedStatement {
  const f = record.fact;
  return db
    .prepare(
      `INSERT INTO reviews
         (repository, id, pr, sha, reviewer, reviewer_kind, state, blocking_count, nonblocking_count,
          parsed, submitted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
    )
    .bind(
      repository,
      f.id,
      f.pr,
      f.sha,
      f.reviewer,
      f.reviewerKind,
      f.state,
      f.blocking,
      f.nonblocking,
      f.parsed,
      f.submittedAt,
    );
}

/** 回の行（D1 の runs）に書く値。無い値は書き直さない（先に書いた値を残す。fire_failures だけは後の値で書き直す） */
export type RunPatch = {
  issue: number;
  run: number;
  job?: Job | null;
  requestedAt?: number;
  firedAt?: number;
  claimedAt?: number;
  endedAt?: number;
  endKind?: RunEndKind;
  outcome?: DoneOutcome;
  fireFailures?: number;
  sessionId?: string | null;
  /** 回の持ち主（いちばん先の起動の依頼のもの） */
  owner?: string;
};

/** 終わりは、もう終わっていれば書き直さない（先の終わりを残す）。行はリポジトリごと */
export function runStatement(db: D1Database, repository: string, p: RunPatch): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO runs
         (repository, issue, run, job, requested_at, fired_at, claimed_at, ended_at, end_kind, outcome,
          fire_failures, session_id, owner)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (repository, issue, run) DO UPDATE SET
         job = COALESCE(runs.job, excluded.job),
         requested_at = COALESCE(runs.requested_at, excluded.requested_at),
         fired_at = COALESCE(runs.fired_at, excluded.fired_at),
         claimed_at = COALESCE(runs.claimed_at, excluded.claimed_at),
         ended_at = CASE WHEN runs.end_kind IS NULL THEN excluded.ended_at ELSE runs.ended_at END,
         outcome = CASE WHEN runs.end_kind IS NULL THEN excluded.outcome ELSE runs.outcome END,
         end_kind = COALESCE(runs.end_kind, excluded.end_kind),
         fire_failures = COALESCE(excluded.fire_failures, runs.fire_failures),
         session_id = COALESCE(runs.session_id, excluded.session_id),
         owner = COALESCE(runs.owner, excluded.owner)`,
    )
    .bind(
      repository,
      p.issue,
      p.run,
      p.job ?? null,
      p.requestedAt ?? null,
      p.firedAt ?? null,
      p.claimedAt ?? null,
      p.endedAt ?? null,
      p.endKind ?? null,
      p.outcome ?? null,
      p.fireFailures ?? null,
      p.sessionId ?? null,
      p.owner ?? null,
    );
}

/**
 * 見直しの記録を D1 の plan_shadow に書く文（engine = plan。migrations/0024_plan_engine.sql）。前の影の決め方
 * だけが使っていた列（turn・work・passed・rule_phase・agree）は NULL
 */
export function planReviewStatement(
  db: D1Database,
  repository: string,
  r: PlanReviewRecord,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO plan_shadow
         (repository, id, issue, at, cause, outcome, detail, api_calls, phase, wait, job, actions,
          next_at, turn, work, run, passed, rule_phase, agree, status_name, status_category,
          want_category, status_differs, engine, read_ms, total_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, NULL, NULL, ?, ?, ?, ?, 'plan', ?, ?)
       ON CONFLICT (id) DO NOTHING`,
    )
    .bind(
      repository,
      r.id,
      r.issue,
      r.at,
      r.cause,
      r.outcome,
      r.detail,
      r.calls,
      r.phase,
      r.wait,
      r.job,
      r.actions,
      r.nextAt,
      r.run,
      r.statusName,
      r.statusCategory,
      r.wantCategory,
      r.statusDiffers,
      r.readMs,
      r.totalMs,
    );
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
