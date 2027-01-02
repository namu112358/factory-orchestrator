import { env } from "cloudflare:workers";
import { beforeEach, vi } from "vitest";

export async function count(sql: string, ...binds: unknown[]): Promise<number> {
  const row = await env.DB.prepare(sql)
    .bind(...binds)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export async function rows<T = Record<string, unknown>>(
  sql: string,
  ...binds: unknown[]
): Promise<T[]> {
  return (
    await env.DB.prepare(sql)
      .bind(...binds)
      .all<T>()
  ).results;
}

/** 1 行を足す文。列の名前は row の鍵のまま */
export const insert = (table: string, row: Record<string, string | number | null>) =>
  env.DB.prepare(
    `INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?")})`,
  ).bind(...Object.values(row));

/** 集計は表の全部を数えるため、試験ごとに空にする */
export async function clearRecords(): Promise<void> {
  await env.DB.batch(
    [
      "tasks",
      "session_signals",
      "director_inbox",
      "director_actions",
      "director_stale_events",
      "turn_transitions",
      "reconcile_fixes",
      "reconcile_runs",
      "routine_fires",
      "routine_fire_attempts",
      "routine_claims",
      "routine_dones",
      "pair_runs",
      "github_events",
      "github_writes",
      "pull_requests",
      "pr_revisions",
      "check_results",
      "reviews",
      "runs",
      "sessions",
      "otel_events",
      "otel_totals",
      "plan_shadow",
      "comment_writes",
      "pull_people_writes",
      "local_findings",
      "local_checks",
      "local_activities",
      "local_ci_checks",
      "policy_proposals",
      "policy_approvals",
      "pull_outcomes",
      "session_pulls",
      "session_works",
      "account_usages",
      "pull_issues",
      "issue_label_runs",
      "pull_risk_runs",
      "review_thread_targets",
      "review_thread_judgments",
      "review_thread_reviews",
      "routine_asks",
      "issue_splits",
      "issue_split_children",
      "split_approvals",
      "pair_mode_changes",
      "afk",
    ]
      .map((table) => env.DB.prepare(`DELETE FROM ${table}`))
      .concat(env.DB.prepare("UPDATE otel_totals_until SET until = 0")),
  );
}

/** その人を AFK にする（until が null なら、終わりの予定が無い） */
export const leave = (login: string, since: number, until: number | null = null) =>
  env.DB.prepare("INSERT INTO afk (login, since, until) VALUES (?, ?, ?)")
    .bind(login, since, until)
    .run();

/** 試験ごとに、偽の時計と空の台帳で始める。ファイルの頭で 1 回呼ぶ */
export const startEachTestClean = (): void =>
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await clearRecords();
    return () => vi.useRealTimers();
  });
