import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import phaseDurationsByTask from "../../queries/phase-durations-by-task.sql?raw";
import phaseDurations from "../../queries/phase-durations.sql?raw";
import { clearQueryTables, MIN, run, transition, githubEvent } from "./support/queries";

clearQueryTables();

/**
 * フェーズ別の時間の見本（時刻は分。0 は基準）。
 * Issue 1: 0 待ち → 1 AI → 11 外 → 21 AI → 26 外 → 36 終わり
 *   待ち 1・AI 10+5=15・外 10+10=20
 * Issue 2: 0 待ち → 3 AI →（8 AI のまま回だけ変わる）→ 23 人（まだ）
 *   待ち 3・AI 20（回の変わる行で分けない）・人は終わっていない
 * Issue 3: 0 待ち → 2 AI → 8 外 → 14 人 → 44 外 → 50 終わり
 *   待ち 2・AI 6・外 6+6=12・人 30
 * Issue 4: 0 待ち → 5 AI（まだ）
 *   待ち 5・AI は終わっていない
 */
const phaseRows = () => [
  transition(1, "human", "waiting", "ready", 0),
  transition(1, "waiting", "ai", "gate", 1 * MIN),
  transition(1, "ai", "outside", "pr-opened", 11 * MIN),
  transition(1, "outside", "ai", "ci-failed", 21 * MIN),
  transition(1, "ai", "outside", "pr-opened", 26 * MIN),
  transition(1, "outside", "done", "merged", 36 * MIN),
  transition(2, "human", "waiting", "ready", 0),
  transition(2, "waiting", "ai", "gate", 3 * MIN),
  transition(2, "ai", "ai", "expire", 8 * MIN),
  transition(2, "ai", "human", "expire", 23 * MIN),
  transition(3, "human", "waiting", "ready", 0),
  transition(3, "waiting", "ai", "gate", 2 * MIN),
  transition(3, "ai", "outside", "pr-opened", 8 * MIN),
  transition(3, "outside", "human", "review-changes", 14 * MIN),
  transition(3, "human", "outside", "review-passed", 44 * MIN),
  transition(3, "outside", "done", "merged", 50 * MIN),
  transition(4, "human", "waiting", "ready", 0),
  transition(4, "waiting", "ai", "gate", 5 * MIN),
];

describe("問い合わせ: フェーズ別の時間", () => {
  it("Issue ごとの時間から、フェーズごとの件数・中央値（偶数・奇数）・最大・終わっていない数を出す", async () => {
    await env.DB.batch(phaseRows());
    expect(await run(phaseDurations)).toEqual([
      // 1・2・3・5 分 → 偶数件なので真ん中の 2 つ（2・3）の平均
      {
        turn: "waiting",
        phase: "関門の待ち",
        issues: 4,
        median_ms: 2.5 * MIN,
        max_ms: 5 * MIN,
        max_issue: 4,
        max_repository: "",
        open_count: 0,
      },
      // 6・15・20 分 → 奇数件なので真ん中の 15。Issue 4 は AI の番のまま
      {
        turn: "ai",
        phase: "実装",
        issues: 3,
        median_ms: 15 * MIN,
        max_ms: 20 * MIN,
        max_issue: 2,
        max_repository: "",
        open_count: 1,
      },
      // 12・20 分 → 偶数件
      {
        turn: "outside",
        phase: "レビューと CI の待ち",
        issues: 2,
        median_ms: 16 * MIN,
        max_ms: 20 * MIN,
        max_issue: 1,
        max_repository: "",
        open_count: 0,
      },
      // 30 分の 1 件。Issue 2 は人の番のまま
      {
        turn: "human",
        phase: "人の待ち",
        issues: 1,
        median_ms: 30 * MIN,
        max_ms: 30 * MIN,
        max_issue: 3,
        max_repository: "",
        open_count: 1,
      },
    ]);
  });

  it("終わっていない区間を、今の時刻までとして数えない（時間にも件数にも入れない）", async () => {
    await env.DB.batch([
      transition(1, "human", "waiting", "ready", 0),
      transition(1, "waiting", "ai", "gate", MIN),
    ]);
    const rows = await run<{
      turn: string;
      issues: number;
      median_ms: number | null;
      open_count: number;
    }>(phaseDurations);
    expect(rows.find((r) => r.turn === "waiting")).toMatchObject({
      issues: 1,
      median_ms: MIN,
      open_count: 0,
    });
    expect(rows.find((r) => r.turn === "ai")).toMatchObject({
      issues: 0,
      median_ms: null,
      open_count: 1,
    });
  });

  it("同じ時刻の行は、入れた順に並べる", async () => {
    await env.DB.batch([
      transition(1, "human", "waiting", "ready", 0),
      transition(1, "waiting", "ai", "gate", 0),
      transition(1, "ai", "outside", "pr-opened", 4 * MIN),
      transition(1, "outside", "done", "merged", 9 * MIN),
    ]);
    const rows = await run<{ turn: string; issues: number; median_ms: number | null }>(
      phaseDurations,
    );
    expect(rows.find((r) => r.turn === "waiting")).toMatchObject({ issues: 1, median_ms: 0 });
    expect(rows.find((r) => r.turn === "ai")).toMatchObject({ issues: 1, median_ms: 4 * MIN });
    expect(rows.find((r) => r.turn === "outside")).toMatchObject({ issues: 1, median_ms: 5 * MIN });
  });

  it("行が 0 件でも、4 つのフェーズの行を返す（件数 0・中央値は NULL）", async () => {
    const rows = await run(phaseDurations);
    expect(rows).toEqual(
      ["waiting", "ai", "outside", "human"].map((turn) => ({
        turn,
        phase: expect.any(String),
        issues: 0,
        median_ms: null,
        max_ms: null,
        max_issue: null,
        max_repository: null,
        open_count: 0,
      })),
    );
  });
});

describe("問い合わせ: フェーズ別の時間（種類・リスク・難しさで分けた版）", () => {
  it("いちばん新しい tasks の値の組ごとに、中央値・件数・最大を出す。ラベルが無いものは (未設定)", async () => {
    await env.DB.batch([
      ...phaseRows(),
      // Issue 1: 古い行（feat・low・low）の後に、ラベルを付け替えた行（fix・mid・mid）。新しい方を使う
      ...githubEvent({
        issue: 1,
        receivedAt: 0,
        task: { type: "feat", risk: "low", difficulty: "low" },
      }),
      ...githubEvent({
        issue: 1,
        receivedAt: 5 * MIN,
        task: { type: "fix", risk: "mid", difficulty: "mid" },
      }),
      ...githubEvent({
        issue: 2,
        receivedAt: 0,
        task: { type: "feat", risk: "low", difficulty: "low" },
      }),
      ...githubEvent({
        issue: 3,
        receivedAt: 0,
        task: { type: "fix", risk: "mid", difficulty: "mid" },
      }),
      // Issue 4 は tasks の行が無い
    ]);
    const rows = await run<Record<string, unknown>>(phaseDurationsByTask);
    const pick = ({
      turn,
      type,
      risk,
      difficulty,
      issues,
      median_ms,
      max_ms,
      max_issue,
    }: Record<string, unknown>) => ({
      turn,
      type,
      risk,
      difficulty,
      issues,
      median_ms,
      max_ms,
      max_issue,
    });
    const none = "(未設定)";
    expect(rows.map(pick)).toEqual([
      {
        turn: "waiting",
        type: none,
        risk: none,
        difficulty: none,
        issues: 1,
        median_ms: 5 * MIN,
        max_ms: 5 * MIN,
        max_issue: 4,
      },
      {
        turn: "waiting",
        type: "feat",
        risk: "low",
        difficulty: "low",
        issues: 1,
        median_ms: 3 * MIN,
        max_ms: 3 * MIN,
        max_issue: 2,
      },
      // Issue 1（1 分）と Issue 3（2 分）→ 偶数件で 1.5 分
      {
        turn: "waiting",
        type: "fix",
        risk: "mid",
        difficulty: "mid",
        issues: 2,
        median_ms: 1.5 * MIN,
        max_ms: 2 * MIN,
        max_issue: 3,
      },
      {
        turn: "ai",
        type: "feat",
        risk: "low",
        difficulty: "low",
        issues: 1,
        median_ms: 20 * MIN,
        max_ms: 20 * MIN,
        max_issue: 2,
      },
      {
        turn: "ai",
        type: "fix",
        risk: "mid",
        difficulty: "mid",
        issues: 2,
        median_ms: 10.5 * MIN,
        max_ms: 15 * MIN,
        max_issue: 1,
      },
      {
        turn: "outside",
        type: "fix",
        risk: "mid",
        difficulty: "mid",
        issues: 2,
        median_ms: 16 * MIN,
        max_ms: 20 * MIN,
        max_issue: 1,
      },
      {
        turn: "human",
        type: "fix",
        risk: "mid",
        difficulty: "mid",
        issues: 1,
        median_ms: 30 * MIN,
        max_ms: 30 * MIN,
        max_issue: 3,
      },
    ]);
    expect(rows[0]?.phase).toBe("関門の待ち");
  });

  it("ラベルが全部 NULL の tasks の行も (未設定) にまとめる。行が 0 件なら結果も 0 件", async () => {
    expect(await run(phaseDurationsByTask)).toEqual([]);
    await env.DB.batch([
      transition(7, "human", "waiting", "ready", 0),
      transition(7, "waiting", "ai", "gate", 2 * MIN),
      ...githubEvent({
        issue: 7,
        receivedAt: 0,
        task: { type: null, risk: null, difficulty: null },
      }),
    ]);
    expect(await run(phaseDurationsByTask)).toMatchObject([
      {
        turn: "waiting",
        type: "(未設定)",
        risk: "(未設定)",
        difficulty: "(未設定)",
        issues: 1,
        median_ms: 2 * MIN,
      },
    ]);
  });
});
