import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import planDurationsByIssue from "../../queries/plan-durations-by-issue.sql?raw";
import planDurationsByPhase from "../../queries/plan-durations-by-phase.sql?raw";
import reviewDurations from "../../queries/review-durations.sql?raw";
import { clearQueryTables, MIN, run, nextId } from "./support/queries";

clearQueryTables();

const planRow = (
  issue: number,
  atMin: number,
  phase: string | null,
  o: { wait?: string; engine?: string | null; outcome?: string } = {},
) =>
  env.DB.prepare(
    `INSERT INTO plan_shadow (id, issue, at, cause, outcome, api_calls, phase, wait, engine)
     VALUES (?, ?, ?, 'reconcile', ?, 1, ?, ?, ?)`,
  ).bind(
    nextId(),
    issue,
    atMin * MIN,
    o.outcome ?? "ok",
    phase,
    o.wait ?? null,
    o.engine === undefined ? "plan" : o.engine,
  );

/** 回の行（時刻は分。NULL はまだ・無い） */
const runRow = (
  issue: number,
  runNo: number,
  job: string,
  t: [number | null, number | null, number | null, number | null],
) =>
  env.DB.prepare(
    `INSERT INTO runs (issue, run, job, requested_at, fired_at, claimed_at, ended_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind(issue, runNo, job, ...t.map((m) => (m === null ? null : m * MIN)));

const prRow = (pr: number, issue: number, mergedMin: number | null) =>
  env.DB.prepare(`INSERT INTO pull_requests (pr, issue, merged_at) VALUES (?, ?, ?)`).bind(
    pr,
    issue,
    mergedMin === null ? null : mergedMin * MIN,
  );

/**
 * plan の工程の時間の見本（時刻は分。0 は基準）。
 * Issue 10: 0 implement-wait →（2 implement-wait のまま）→ 5 implementing →（6 のまま）→ 20 review-wait
 *   → 30 fix-wait → 32 fixing → 40 review-wait → 50 approve-wait → 55 done
 *   implement-wait 5（同じ状態の行で分けない）・implementing 15・review-wait 10+10=20・fix-wait 2・fixing 8・approve-wait 5
 *   3 分に影の行（engine が shadow・NULL）、4 分に読めなかった行があるが、数えない（数えると implement-wait が分かれる）
 *   回: 1 implement（5・6・8・20）・2 fix（30・31・32・40）・3 fix（45 に頼んだが起動していない）
 *     fire 1+1=2・start 2+1=3・implement 12・fix 8・fixes 2
 *   PR: 100 は 54 にマージ・99 はマージしていない → total 54
 * Issue 11（切り替えの前から）: 0 review-wait → 10 human-wait(answer) →（25 answer のまま）→ 30 human-wait(help)
 *   → 40 implementing（まだ）
 *   review-wait 10・human-wait answer 20・help 10（合計 30）・implementing は終わっていない。implement-wait が無いので total は NULL
 * Issue 12: 0 refine-wait → 3 refining → 10 implement-wait → 12 implementing → 30 human-wait(help) → 50 done
 *   refine-wait 3・refining 7・implement-wait 2・implementing 18・human-wait help 20。マージが無いので total は 50-10=40
 * Issue 13: 影の行だけ（どちらの問い合わせにも出ない）
 */
const planRows = () => [
  planRow(10, 0, "implement-wait"),
  planRow(10, 2, "implement-wait"),
  planRow(10, 3, "human-wait", { wait: "answer", engine: "shadow" }),
  planRow(10, 3, "human-wait", { wait: "answer", engine: null }),
  planRow(10, 4, "human-wait", { wait: "answer", outcome: "failed" }),
  planRow(10, 5, "implementing"),
  planRow(10, 6, "implementing"),
  planRow(10, 20, "review-wait"),
  planRow(10, 30, "fix-wait"),
  planRow(10, 32, "fixing"),
  planRow(10, 40, "review-wait"),
  planRow(10, 50, "approve-wait"),
  planRow(10, 55, "done"),
  runRow(10, 1, "implement", [5, 6, 8, 20]),
  runRow(10, 2, "fix", [30, 31, 32, 40]),
  runRow(10, 3, "fix", [45, null, null, null]),
  prRow(99, 10, null),
  prRow(100, 10, 54),
  planRow(11, 0, "review-wait"),
  planRow(11, 10, "human-wait", { wait: "answer" }),
  planRow(11, 25, "human-wait", { wait: "answer" }),
  planRow(11, 30, "human-wait", { wait: "help" }),
  planRow(11, 40, "implementing"),
  planRow(12, 0, "refine-wait"),
  planRow(12, 3, "refining"),
  planRow(12, 10, "implement-wait"),
  planRow(12, 12, "implementing"),
  planRow(12, 30, "human-wait", { wait: "help" }),
  planRow(12, 50, "done"),
  planRow(13, 0, "implement-wait", { engine: "shadow" }),
  planRow(13, 9, "implementing", { engine: null }),
];

const PLAN_PHASES = [
  "refine-wait",
  "refining",
  "research-wait",
  "researching",
  "implement-wait",
  "implementing",
  "review-wait",
  "approve-wait",
  "fix-wait",
  "fixing",
  "human-wait",
  "human-driven",
];

describe("問い合わせ: plan の状態ごとの時間", () => {
  it("行が 0 件でも、done を除く 12 の状態の行を返す（件数 0・中央値は NULL）", async () => {
    expect(await run(planDurationsByPhase)).toEqual(
      PLAN_PHASES.map((phase) => ({
        phase,
        wait: null,
        issues: 0,
        median_ms: null,
        max_ms: null,
        max_issue: null,
        max_repository: null,
        open_count: 0,
      })),
    );
  });

  it("同じ状態の行をまとめ、終わった区間だけを足し、人待ちを理由ごとにも分ける", async () => {
    await env.DB.batch(planRows());
    const row = (
      phase: string,
      wait: string | null,
      issues: number,
      median: number | null,
      max: number | null,
      maxIssue: number | null,
      open = 0,
    ) => ({
      phase,
      wait,
      issues,
      median_ms: median === null ? null : median * MIN,
      max_ms: max === null ? null : max * MIN,
      max_issue: maxIssue,
      // 見本の行は直に入れたので、リポジトリの列は既定の値
      max_repository: maxIssue === null ? null : "",
      open_count: open,
    });
    expect(await run(planDurationsByPhase)).toEqual([
      row("refine-wait", null, 1, 3, 3, 12),
      row("refining", null, 1, 7, 7, 12),
      row("research-wait", null, 0, null, null, null),
      row("researching", null, 0, null, null, null),
      // 5・2 分 → 偶数件なので平均。Issue 10 は 2 分の行で分けず、影の行・読めなかった行でも分けない
      row("implement-wait", null, 2, 3.5, 5, 10),
      // 15・18 分。Issue 11 は終わっていない
      row("implementing", null, 2, 16.5, 18, 12, 1),
      row("review-wait", null, 2, 15, 20, 10),
      row("approve-wait", null, 1, 5, 5, 10),
      row("fix-wait", null, 1, 2, 2, 10),
      row("fixing", null, 1, 8, 8, 10),
      // 理由を問わず足す: Issue 11 は 20+10=30・Issue 12 は 20
      row("human-wait", null, 2, 25, 30, 11),
      row("human-wait", "answer", 1, 20, 20, 11),
      row("human-wait", "help", 2, 15, 20, 12),
      row("human-driven", null, 0, null, null, null),
    ]);
  });
});

describe("問い合わせ: plan の工程の時間（Issue ごと）", () => {
  it("区間と回と PR から、Issue ごとの時間を出す", async () => {
    await env.DB.batch(planRows());
    const m = (n: number) => n * MIN;
    expect(await run(planDurationsByIssue)).toEqual([
      {
        repository: "",
        issue: 10,
        first_at: 0,
        first_phase: "implement-wait",
        implement_wait_ms: m(5),
        fire_ms: m(2),
        start_ms: m(3),
        implement_ms: m(12),
        fix_ms: m(8),
        review_wait_ms: m(20),
        approve_wait_ms: m(5),
        human_wait_ms: null,
        fixes: 2,
        // マージ（54 分）まで。done（55 分）ではない
        total_ms: m(54),
      },
      {
        repository: "",
        issue: 11,
        first_at: 0,
        first_phase: "review-wait",
        implement_wait_ms: null,
        fire_ms: null,
        start_ms: null,
        implement_ms: null,
        fix_ms: null,
        review_wait_ms: m(10),
        approve_wait_ms: null,
        human_wait_ms: m(30),
        fixes: 0,
        total_ms: null,
      },
      {
        repository: "",
        issue: 12,
        first_at: 0,
        first_phase: "refine-wait",
        implement_wait_ms: m(2),
        fire_ms: null,
        start_ms: null,
        implement_ms: null,
        fix_ms: null,
        review_wait_ms: null,
        approve_wait_ms: null,
        human_wait_ms: m(20),
        fixes: 0,
        // マージが無いので、最初の implement-wait（10 分）から done（50 分）まで
        total_ms: m(40),
      },
    ]);
  });
});

describe("問い合わせ: 見直しにかかった時間（Issue #196）", () => {
  const H5 = Date.UTC(2026, 11, 16, 5);
  const H6 = Date.UTC(2026, 11, 16, 6);
  const reviewRow = (
    repository: string,
    at: number,
    readMs: number | null,
    totalMs: number | null,
    engine: string | null = "plan",
  ) =>
    env.DB.prepare(
      `INSERT INTO plan_shadow (repository, id, issue, at, cause, outcome, api_calls, engine, read_ms, total_ms)
       VALUES (?, ?, 1, ?, 'reconcile', 'ok', 1, ?, ?, ?)`,
    ).bind(repository, nextId(), at, engine, readMs, totalMs);

  it("リポジトリと時間帯ごとに、件数・中央値（偶数件は真ん中の 2 つの平均）・最大を出す", async () => {
    await env.DB.batch([
      // a/x の 05 時: 奇数件（3 件）。read 10・20・30 → 中央値 20、total 25・40・100 → 中央値 40
      reviewRow("a/x", H5 + 1 * MIN, 30, 40),
      reviewRow("a/x", H5 + 2 * MIN, 10, 100),
      reviewRow("a/x", H5 + 59 * MIN, 20, 25),
      // 数えない: engine が NULL の行・時間の列が NULL の行（0028 を当てる前）
      reviewRow("a/x", H5 + 3 * MIN, 999, 999, null),
      reviewRow("a/x", H5 + 4 * MIN, null, null),
      // a/x の 06 時: 偶数件（4 件）。read 1・2・5・8 → 中央値 3.5、total 3・4・9・10 → 中央値 6.5
      reviewRow("a/x", H6, 5, 9),
      reviewRow("a/x", H6 + 1 * MIN, 1, 3),
      reviewRow("a/x", H6 + 2 * MIN, 8, 10),
      reviewRow("a/x", H6 + 3 * MIN, 2, 4),
      // b/y の 05 時: 別のリポジトリ（2 件）
      reviewRow("b/y", H5 + 5 * MIN, 50, 60),
      reviewRow("b/y", H5 + 6 * MIN, 70, 80),
    ]);
    expect(await run(reviewDurations)).toEqual([
      {
        repository: "a/x",
        hour: "2026-12-16 06:00",
        reviews: 4,
        read_median: 3.5,
        read_max: 8,
        total_median: 6.5,
        total_max: 10,
      },
      {
        repository: "a/x",
        hour: "2026-12-16 05:00",
        reviews: 3,
        read_median: 20,
        read_max: 30,
        total_median: 40,
        total_max: 100,
      },
      {
        repository: "b/y",
        hour: "2026-12-16 05:00",
        reviews: 2,
        read_median: 60,
        read_max: 70,
        total_median: 70,
        total_max: 80,
      },
    ]);
  });

  it("時間の入った plan の行が無ければ、行を返さない", async () => {
    await env.DB.batch([reviewRow("a/x", H5, null, null), reviewRow("a/x", H5, 5, 5, null)]);
    expect(await run(reviewDurations)).toEqual([]);
  });
});
