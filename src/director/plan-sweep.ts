/** 毎時の突き合わせの読み飛ばし（判定は core/sweep-skip.ts）を、オーケストレーターの台帳につなぐ */
import type { SweepList } from "../github/core/issue-stamp.ts";
import { ENV_NAMES } from "../repository/core/env-names.ts";
import { nextSeen, type SweepRow, type SweepSeen, unchangedIssues } from "./core/sweep-skip.ts";
import type { PlanHost } from "./plan-host.ts";
import type { PlanSql } from "./plan-store.ts";

export type { SweepList } from "../github/core/issue-stamp.ts";

/** 毎時の突き合わせで、見直しに積んだ数と、変わっていないので読み飛ばした数 */
export type SweepCount = { swept: number; skipped: number };

const SEEN_KEY = "plan.sweepSeen";

const OPEN = `
    SELECT DISTINCT r.issue FROM plan_runs r JOIN plan_issues i ON i.issue = r.issue
     WHERE r.end IS NULL AND r.requested_at > COALESCE(i.closed_at, -1)
     UNION SELECT DISTINCT w.issue FROM plan_waits w JOIN plan_issues i ON i.issue = w.issue
     WHERE w.released_at IS NULL AND w.since > COALESCE(i.closed_at, -1)
     UNION SELECT issue FROM plan_issues WHERE phase IS NULL OR phase NOT IN ('done', 'human-driven')
     UNION SELECT issue FROM plan_issues WHERE touch_live = 1`;

/**
 * 台帳では終わっていないのに、読めた一覧に無い Issue（閉じた・移された）。OPEN に入らない、人が進めている Issue も、閉じた
 * Webhook が届かなければここで終わりにする。会話で進めた PR の行は、Issue ではないので除く
 */
const goneIssues = (sql: PlanSql, list: SweepList): number[] =>
  sql
    .exec<{ issue: number }>(
      `SELECT i.issue FROM plan_issues i WHERE i.turn != 'done'
         AND NOT EXISTS (SELECT 1 FROM pulls p WHERE p.pr = i.issue)
         AND i.issue NOT IN (SELECT value FROM json_each(?))`,
      JSON.stringify(list.stamps.map(([issue]) => issue)),
    )
    .toArray()
    .map((r) => r.issue);

/** 台帳から見直しに積む Issue（選び方は PlanEngine の sweep）。list があれば、一覧に無いものも足す */
export function openIssues(sql: PlanSql, list: SweepList | null): number[] {
  const open = sql
    .exec<{ issue: number }>(OPEN)
    .toArray()
    .map((r) => r.issue);
  return list === null ? open : [...open, ...goneIssues(sql, list)];
}

/** 変わらない印は書き直さない */
export function keepStamp(sql: PlanSql, issue: number, stamp: string | null): void {
  sql.exec(
    "UPDATE plan_issues SET seen_stamp = ? WHERE issue = ? AND seen_stamp IS NOT ?",
    stamp,
    issue,
    stamp,
  );
}

/** Worker の版と、リポジトリごとに変えられる設定（秘密の値は入らない） */
function basisOf(env: Env): string {
  const values = env as unknown as Record<string, unknown>;
  const settings = ENV_NAMES.filter((row) => row.perRepository === true).map(({ name }) => [
    name,
    values[name] ?? null,
  ]);
  return JSON.stringify([env.CF_VERSION_METADATA.id, settings]);
}

/** 一覧にあるのに、台帳が開いていると知らない PR */
function unknownPulls(sql: PlanSql, listed: readonly number[]): number[] {
  const open = sql
    .exec<{ pr: number }>(
      "SELECT pr FROM pulls WHERE open = 1 AND pr IN (SELECT value FROM json_each(?))",
      JSON.stringify(listed),
    )
    .toArray();
  const known = new Set(open.map((r) => r.pr));
  return listed.filter((pr) => !known.has(pr));
}

// turn != 'done' は、部分索引 plan_issues_open を使わせるため（済んだ Issue は印を控えない）
const ROWS = `
  SELECT i.issue, i.seen_stamp AS stamp, i.next_at, i.touch_live,
    i.labels_key IS NOT NULL OR i.mode_add IS NOT NULL OR i.assess_labels IS NOT NULL
      OR i.owner_hold IS 'handoff' AS unsettled,
    EXISTS (SELECT 1 FROM plan_runs r WHERE r.issue = i.issue AND r.end IS NULL
      AND r.requested_at > COALESCE(i.closed_at, -1)) AS running,
    EXISTS (SELECT 1 FROM plan_answer_checks c WHERE c.issue = i.issue) AS unasked,
    i.issue IN (SELECT p.issue FROM pulls p WHERE p.issue IS NOT NULL
      AND p.pr IN (SELECT value FROM json_each(?))) AS pulled
  FROM plan_issues i WHERE i.turn != 'done' AND i.seen_stamp IS NOT NULL`;

function sweepRows(sql: PlanSql, listed: readonly number[]): SweepRow[] {
  return sql
    .exec<{
      issue: number;
      stamp: string;
      next_at: number | null;
      touch_live: number;
      unsettled: number;
      running: number;
      unasked: number;
      pulled: number;
    }>(ROWS, JSON.stringify(listed))
    .toArray()
    .map((r) => ({
      issue: r.issue,
      stamp: r.stamp,
      nextAt: r.next_at,
      touchLive: r.touch_live === 1,
      unsettled: r.unsettled === 1,
      running: r.running === 1,
      unasked: r.unasked === 1,
      pulled: r.pulled === 1,
    }));
}

/** 読み飛ばす Issue。今の版・設定・知らない PR と、全部を見直した時刻を、次の突き合わせのために控える */
export function unchangedSince(host: PlanHost, list: SweepList, now: number): Set<number> {
  const { sql, kv } = host;
  const before = kv.get<SweepSeen>(SEEN_KEY) ?? null;
  const view = { basis: basisOf(host.env()), pulls: unknownPulls(sql, list.pulls) };
  const seen = nextSeen(before, view, now);
  if (JSON.stringify(before) !== JSON.stringify(seen)) kv.put(SEEN_KEY, seen);
  return seen.fullAt === now ? new Set() : unchangedIssues(sweepRows(sql, list.pulls), list, now);
}
