import { env } from "cloudflare:workers";
import { beforeEach } from "vitest";

// 問い合わせは queries/*.sql をそのまま流す（ここには書き写さない）。期待の値は、各テストの見本の行から手で計算したもの。
export const MIN = 60_000;

export const run = async <T = Record<string, unknown>>(sql: string): Promise<T[]> =>
  (await env.DB.prepare(sql).all<T>()).results;

export const clearQueryTables = () =>
  beforeEach(async () => {
    // tasks は github_events を参照するので、先に消す
    await env.DB.batch(
      [
        "routine_claims",
        "routine_fire_attempts",
        "tasks",
        "session_signals",
        "director_inbox",
        "director_actions",
        "turn_transitions",
        "github_events",
        "plan_shadow",
        "runs",
        "pull_requests",
      ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
    );
  });

let seq = 0;
export const nextId = () => `id-${++seq}`;

/** 入れた順が、同じ時刻のときの並びになる */
export const transition = (issue: number, from: string, to: string, reason: string, at: number) =>
  env.DB.prepare(
    `INSERT INTO turn_transitions (id, issue, from_turn, to_turn, reason, run, at)
     VALUES (?, ?, ?, ?, ?, 1, ?)`,
  ).bind(nextId(), issue, from, to, reason, at);

/** GitHub の出来事。tasks を付けるときは、同じ配送の ID で 1 行入れる（外部キーのため、出来事が先） */
export const githubEvent = (o: {
  issue: number;
  receivedAt: number;
  event?: string;
  action?: string;
  label?: string;
  task?: { type: string | null; risk: string | null; difficulty: string | null };
}) => {
  const id = nextId();
  const statements = [
    env.DB.prepare(
      `INSERT INTO github_events (delivery_id, event, action, issue, label, received_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(id, o.event ?? "issues", o.action ?? "labeled", o.issue, o.label ?? null, o.receivedAt),
  ];
  if (o.task) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO tasks (delivery_id, issue, type, risk, difficulty, received_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(id, o.issue, o.task.type, o.task.risk, o.task.difficulty, o.receivedAt),
    );
  }
  return statements;
};

export const action = (
  o: { issue: number; at: number; reason: string; processedAt?: number } & (
    | { type: "fire"; run: number; job: string }
    | { type: "label" }
  ),
) =>
  env.DB.prepare(
    `INSERT INTO director_actions (id, issue, type, run, job, shadow, reason, at, processed_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
  ).bind(
    nextId(),
    o.issue,
    o.type,
    o.type === "fire" ? o.run : null,
    o.type === "fire" ? o.job : null,
    o.reason,
    o.at,
    o.processedAt ?? null,
  );

export const fire = (
  issue: number,
  runNo: number,
  at: number,
  reason = "gate",
  job = "implement",
) => action({ type: "fire", issue, run: runNo, job, reason, at });
export const claimLabel = (issue: number, at: number, reason = "claim") =>
  action({ type: "label", issue, reason, at });

export const claimRow = (
  issue: number,
  runNo: number,
  at: number,
  claimed = true,
  { job = "implement", sessionId = null }: { job?: string; sessionId?: string | null } = {},
) =>
  env.DB.prepare(
    `INSERT INTO routine_claims (id, issue, run, job, claimed, session_id, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind(nextId(), issue, runNo, claimed ? job : null, claimed ? 1 : 0, sessionId, at);

export const attempt = (
  issue: number,
  runNo: number,
  result: string | null = "fired",
  job = "implement",
  at = 0,
) =>
  env.DB.prepare(
    `INSERT INTO routine_fire_attempts (id, issue, run, job, result, called_at) VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(nextId(), issue, runNo, job, result, at);

export const signal = (kind: string) =>
  env.DB.prepare(
    `INSERT INTO session_signals (kind, session_id, hook, at, received_at) VALUES (?, 's', 'h', 0, 0)`,
  ).bind(kind);
