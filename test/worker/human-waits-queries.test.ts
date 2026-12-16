import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import humanWaitsByDay from "../../queries/human-waits-by-day.sql?raw";
import humanWaits from "../../queries/human-waits.sql?raw";

// 問い合わせは queries/human-waits*.sql をそのまま流す（ここには書き写さない）。期待の値は、下の見本の行から手で計算したもの。
// queries.test.ts とぶつからないよう、別のファイルにしている（Issue #190）。
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** 2026-01-01T00:00:00Z（UTC の日の始まり） */
const DAY0 = Date.UTC(2026, 0, 1);
/** 見本の行のリポジトリ（max_repository に出る） */
const REPO = "owner/repo";

const REASONS = [
  "answer",
  "check-halted",
  "expired",
  "fire-failed",
  "fix-limit",
  "human",
  "missing",
  "pr-closed",
  "pr-missing",
  "ready-failed",
  "routine-failed",
];

const run = async <T = Record<string, unknown>>(sql: string): Promise<T[]> =>
  (await env.DB.prepare(sql).all<T>()).results;

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM plan_shadow").run();
});

let seq = 0;

/** 見直しの行（時刻は DAY0 からの分。wait が null は人待ちでない。既定は engine = plan・outcome = ok） */
const row = (
  issue: number,
  atMin: number,
  wait: string | null,
  o: { engine?: string | null; outcome?: string } = {},
) =>
  env.DB.prepare(
    `INSERT INTO plan_shadow (id, repository, issue, at, cause, outcome, api_calls, phase, wait, engine)
     VALUES (?, ?, ?, ?, 'reconcile', ?, 1, ?, ?, ?)`,
  ).bind(
    `hw-${++seq}`,
    REPO,
    issue,
    DAY0 + atMin * MIN,
    o.outcome ?? "ok",
    wait === null ? "implementing" : "human-wait",
    wait,
    o.engine === undefined ? "plan" : o.engine,
  );

type ReasonRow = {
  reason: string;
  entries: number;
  issues: number;
  median_ms: number | null;
  max_ms: number | null;
  max_repository: string | null;
  max_issue: number | null;
  open_count: number;
};

type DayRow = {
  day: string;
  reason: string;
  entries: number;
  resolved: number;
  median_ms: number | null;
  max_ms: number | null;
  open_count: number;
};

const byReason = async () => {
  const rows = await run<ReasonRow>(humanWaits);
  return new Map(rows.map((r) => [r.reason, r]));
};

const empty = (reason: string): ReasonRow => ({
  reason,
  entries: 0,
  issues: 0,
  median_ms: null,
  max_ms: null,
  max_repository: null,
  max_issue: null,
  open_count: 0,
});

describe("queries/human-waits.sql（人待ちの理由ごとの回数と時間）", () => {
  it("記録が 0 件でも、11 の理由の行を昇順で出す", async () => {
    const rows = await run<ReasonRow>(humanWaits);
    expect(rows).toEqual(REASONS.map(empty));
  });

  it("同じ理由が続く行は 1 つの区間にまとまり、時刻の差で数える", async () => {
    await env.DB.batch([
      row(1, 0, null),
      row(1, 10, "answer"),
      row(1, 20, "answer"),
      row(1, 30, "answer"),
      row(1, 40, null),
      row(1, 50, null),
    ]);
    const rows = await byReason();
    expect(rows.get("answer")).toEqual({
      reason: "answer",
      entries: 1,
      issues: 1,
      median_ms: 30 * MIN,
      max_ms: 30 * MIN,
      max_repository: REPO,
      max_issue: 1,
      open_count: 0,
    });
    expect(rows.get("human")).toEqual(empty("human"));
  });

  it("別の理由に変わると、前の区間が終わり、新しい区間を 1 回として数える", async () => {
    await env.DB.batch([
      row(2, 0, "answer"),
      row(2, 15, "human"),
      row(2, 20, "human"),
      row(2, 25, null),
      // 同じ時刻の行は入れた順（rowid）に並ぶ。answer → human で、human の区間は 70 分から
      row(2, 60, "answer"),
      row(2, 70, "answer"),
      row(2, 70, "human"),
      row(2, 100, null),
    ]);
    const rows = await byReason();
    expect(rows.get("answer")).toMatchObject({
      entries: 2,
      issues: 1,
      median_ms: 12.5 * MIN,
      max_ms: 15 * MIN,
      max_repository: REPO,
      max_issue: 2,
      open_count: 0,
    });
    expect(rows.get("human")).toMatchObject({
      entries: 2,
      issues: 1,
      median_ms: 20 * MIN,
      max_ms: 30 * MIN,
      max_repository: REPO,
      max_issue: 2,
      open_count: 0,
    });
  });

  it("終わっていない区間は時間に入れず、entries と open_count に数える", async () => {
    await env.DB.batch([
      row(3, 0, "missing"),
      row(3, 10, null),
      row(4, 0, "missing"),
      row(4, 500, "missing"),
      row(5, 5, "fix-limit"),
    ]);
    const rows = await byReason();
    expect(rows.get("missing")).toEqual({
      reason: "missing",
      entries: 2,
      issues: 2,
      median_ms: 10 * MIN,
      max_ms: 10 * MIN,
      max_repository: REPO,
      max_issue: 3,
      open_count: 1,
    });
    expect(rows.get("fix-limit")).toEqual({
      reason: "fix-limit",
      entries: 1,
      issues: 1,
      median_ms: null,
      max_ms: null,
      max_repository: null,
      max_issue: null,
      open_count: 1,
    });
  });

  it("engine が plan でない行と、outcome が ok でない行は数えない", async () => {
    await env.DB.batch([
      // 影の行・engine が NULL の行・読めなかった行だけの Issue は、どこにも出ない
      row(6, 0, "pr-closed", { engine: "shadow" }),
      row(6, 1, "pr-closed", { engine: null }),
      row(6, 2, "pr-closed", { outcome: "failed" }),
      row(6, 3, null, { outcome: "failed" }),
      // 間に入った数えない行（NULL の行）は、区間を切らない
      row(7, 0, "expired"),
      row(7, 10, null, { engine: "shadow" }),
      row(7, 20, null, { outcome: "rate-limited" }),
      row(7, 30, "routine-failed", { engine: null }),
      row(7, 40, null),
    ]);
    const rows = await byReason();
    expect(rows.get("pr-closed")).toEqual(empty("pr-closed"));
    expect(rows.get("routine-failed")).toEqual(empty("routine-failed"));
    expect(rows.get("expired")).toMatchObject({
      entries: 1,
      median_ms: 40 * MIN,
      max_ms: 40 * MIN,
      max_repository: REPO,
      max_issue: 7,
    });
    expect((await run(humanWaitsByDay)).length).toBe(1);
  });

  it("中央値は、件数が奇数なら真ん中、偶数なら真ん中の 2 つの平均", async () => {
    await env.DB.batch([
      // check-halted: 10・20・60 分（奇数 → 20 分）。Issue 8 は 2 回入る
      row(8, 0, "check-halted"),
      row(8, 10, null),
      row(8, 20, "check-halted"),
      row(8, 40, null),
      row(9, 0, "check-halted"),
      row(9, 60, null),
      // ready-failed: 10・20・30・70 分（偶数 → 25 分）
      row(10, 0, "ready-failed"),
      row(10, 10, null),
      row(11, 0, "ready-failed"),
      row(11, 20, null),
      row(12, 0, "ready-failed"),
      row(12, 30, null),
      row(13, 0, "ready-failed"),
      row(13, 70, null),
    ]);
    const rows = await byReason();
    expect(rows.get("check-halted")).toEqual({
      reason: "check-halted",
      entries: 3,
      issues: 2,
      median_ms: 20 * MIN,
      max_ms: 60 * MIN,
      max_repository: REPO,
      max_issue: 9,
      open_count: 0,
    });
    expect(rows.get("ready-failed")).toEqual({
      reason: "ready-failed",
      entries: 4,
      issues: 4,
      median_ms: 25 * MIN,
      max_ms: 70 * MIN,
      max_repository: REPO,
      max_issue: 13,
      open_count: 0,
    });
  });
});

describe("queries/human-waits-by-day.sql（人待ちの理由ごとの日ごとの推移）", () => {
  it("記録が 0 件なら 0 行", async () => {
    expect(await run(humanWaitsByDay)).toEqual([]);
  });

  it("入った日（UTC）ごと・理由ごとに分け、日をまたぐ区間は入った日に数える", async () => {
    const dayMin = DAY / MIN;
    await env.DB.batch([
      // 1 日めの 23:50 に入り、2 日めの 00:30 に解ける（40 分。1 日めに数える）
      row(20, 23 * 60 + 50, "answer"),
      row(20, dayMin + 30, null),
      // 2 日め: answer が 20 分と 30 分（中央値 25 分）・終わっていない answer が 1 つ
      row(21, dayMin + 60, "answer"),
      row(21, dayMin + 80, null),
      row(22, dayMin + 60, "answer"),
      row(22, dayMin + 90, null),
      row(23, dayMin + 120, "answer"),
      // 2 日め: human が 1 つ（日を変えない別の理由）
      row(24, dayMin + 10, "human"),
      row(24, dayMin + 15, null),
    ]);
    expect(await run<DayRow>(humanWaitsByDay)).toEqual([
      {
        day: "2026-01-01",
        reason: "answer",
        entries: 1,
        resolved: 1,
        median_ms: 40 * MIN,
        max_ms: 40 * MIN,
        open_count: 0,
      },
      {
        day: "2026-01-02",
        reason: "answer",
        entries: 3,
        resolved: 2,
        median_ms: 25 * MIN,
        max_ms: 30 * MIN,
        open_count: 1,
      },
      {
        day: "2026-01-02",
        reason: "human",
        entries: 1,
        resolved: 1,
        median_ms: 5 * MIN,
        max_ms: 5 * MIN,
        open_count: 0,
      },
    ]);
  });

  it("終わった区間が無い組は、中央値と最大が NULL", async () => {
    await env.DB.batch([row(30, 0, "pr-missing"), row(30, 5, "pr-missing")]);
    expect(await run<DayRow>(humanWaitsByDay)).toEqual([
      {
        day: "2026-01-01",
        reason: "pr-missing",
        entries: 1,
        resolved: 0,
        median_ms: null,
        max_ms: null,
        open_count: 1,
      },
    ]);
  });
});
