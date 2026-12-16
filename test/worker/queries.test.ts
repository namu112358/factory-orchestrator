import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import doubleLaunch from "../../queries/double-launch.sql?raw";
import emptyLaunchRatio from "../../queries/empty-launch-ratio.sql?raw";
import fireRateLimit from "../../queries/fire-rate-limit.sql?raw";
import fireRateLimits from "../../queries/fire-rate-limits.sql?raw";
import inboxBacklog from "../../queries/inbox-backlog.sql?raw";
import phaseDurationsByTask from "../../queries/phase-durations-by-task.sql?raw";
import phaseDurations from "../../queries/phase-durations.sql?raw";
import planDurationsByIssue from "../../queries/plan-durations-by-issue.sql?raw";
import planDurationsByPhase from "../../queries/plan-durations-by-phase.sql?raw";
import readyToLaunch from "../../queries/ready-to-launch.sql?raw";
import reviewDurations from "../../queries/review-durations.sql?raw";
import shadowWrites from "../../queries/shadow-writes.sql?raw";
import stopReasons from "../../queries/stop-reasons.sql?raw";

// 問い合わせは queries/*.sql をそのまま流す（ここには書き写さない）。期待の値は、下の見本の行から手で計算したもの。
const MIN = 60_000;

const run = async <T = Record<string, unknown>>(sql: string): Promise<T[]> =>
  (await env.DB.prepare(sql).all<T>()).results;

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
const nextId = () => `id-${++seq}`;

/** 番の移り。入れた順が、同じ時刻のときの並びになる */
const transition = (issue: number, from: string, to: string, reason: string, at: number) =>
  env.DB.prepare(
    `INSERT INTO turn_transitions (id, issue, from_turn, to_turn, reason, run, at)
     VALUES (?, ?, ?, ?, ?, 1, ?)`,
  ).bind(nextId(), issue, from, to, reason, at);

/** GitHub の出来事。tasks を付けるときは、同じ配送の ID で 1 行入れる（外部キーのため、出来事が先） */
const githubEvent = (o: {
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

/** 指揮が決めたすること。fire と label のどちらか */
const action = (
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

const fire = (issue: number, run: number, at: number, reason = "gate", job = "implement") =>
  action({ type: "fire", issue, run, job, reason, at });
const claimLabel = (issue: number, at: number, reason = "claim") =>
  action({ type: "label", issue, reason, at });

/** /claim を受けた記録（取れた・取れなかった） */
const claimRow = (issue: number, run: number, at: number, claimed = true, job = "implement") =>
  env.DB.prepare(
    `INSERT INTO routine_claims (id, issue, run, job, claimed, received_at) VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(nextId(), issue, run, claimed ? job : null, claimed ? 1 : 0, at);

/** /fire を 1 回呼んだ記録 */
const attempt = (
  issue: number,
  run: number,
  result: string | null = "fired",
  job = "implement",
  at = 0,
) =>
  env.DB.prepare(
    `INSERT INTO routine_fire_attempts (id, issue, run, job, result, called_at) VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(nextId(), issue, run, job, result, at);

const signal = (kind: string) =>
  env.DB.prepare(
    `INSERT INTO session_signals (kind, session_id, hook, at, received_at) VALUES (?, 's', 'h', 0, 0)`,
  ).bind(kind);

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

describe("問い合わせ: 二重の着手の数", () => {
  it("同じ Issue の同じ回を 2 つ以上が取った組を数え、重なりの跡（帰した呼び出し・2 回めの起動・依頼の重なり）も数える", async () => {
    await env.DB.batch([
      claimRow(20, 1, 0), // Issue 20 の回 1 は 3 つが取った（指揮の誤りがあったときの形）
      claimRow(20, 1, MIN),
      claimRow(20, 1, 2 * MIN),
      claimRow(20, 2, 3 * MIN), // 回 2 は 1 つだけ
      claimRow(21, 1, 0, true, "rereview"), // Issue 21 の回 1 は 2 つ（仕事は分けない）
      claimRow(21, 1, MIN, true, "rereview"),
      claimRow(22, 1, 0), // Issue 22 は 1 つが取り、後の 2 つは帰した
      claimRow(22, 1, MIN, false),
      claimRow(22, 1, MIN, false),
      claimRow(23, 1, 0, false), // 取れた呼び出しの無い回の「取れない」は、帰した数に入れない
      attempt(22, 1), // Issue 22 の回 1 は 2 回起動した
      attempt(22, 1),
      attempt(22, 2, "rate-limited"), // fired でない呼び出しは数えない
      attempt(22, 2, "rate-limited"),
      attempt(24, 1, "fired", "implement"), // 仕事が違えば別の依頼
      attempt(24, 1, "fired", "rereview"),
      attempt(27, 1, null), // 結果の分からない試みと起動 → 2 回起動したかもしれない
      attempt(27, 1),
      fire(25, 1, 0), // Issue 25 の回 1 は、起動を 2 回頼んだ
      fire(25, 1, MIN),
      fire(25, 2, 2 * MIN),
      claimLabel(26, MIN), // label の行は数えない
      claimLabel(26, MIN),
    ]);
    // 組は 2 つ（20 の回 1・21 の回 1）・余分は 2 + 1 = 3・Issue は 2 つ・帰したのは 22 の 2 つ・
    // 2 回の起動は 22 の回 1 と 27 の回 1（結果の分からない試みも数える）・依頼の重なりは 25 の回 1
    expect(await run(doubleLaunch)).toEqual([
      {
        double_runs: 2,
        extra_claims: 3,
        issues: 2,
        turned_away: 2,
        double_fired: 2,
        double_requests: 1,
      },
    ]);
  });

  it("記録が 0 件のときは、どれも 0 の 1 行を返す", async () => {
    expect(await run(doubleLaunch)).toEqual([
      {
        double_runs: 0,
        extra_claims: 0,
        issues: 0,
        turned_away: 0,
        double_fired: 0,
        double_requests: 0,
      },
    ]);
  });
});

describe("問い合わせ: 空振りの起動の割合", () => {
  it("実装の起動のうち、同じ Issue・同じ回で取れた /claim に結べないものの割合を出す", async () => {
    await env.DB.batch([
      attempt(10, 1),
      claimRow(10, 1, MIN), // 回 1 は着手あり
      attempt(10, 2), // 回 2 は着手なし
      attempt(11, 1),
      claimRow(11, 1, MIN, false), // 取れなかった /claim は着手に数えない
      attempt(12, 1), // 2 回起動して 1 つが取った → 空振りは 1
      attempt(12, 1),
      claimRow(12, 1, MIN),
      claimRow(12, 1, MIN, false),
      attempt(13, 1),
      claimRow(13, 2, MIN), // 回が違う /claim は結ばない → 着手なし
      attempt(14, 1, "fired", "rereview"), // rereview は数えない
      attempt(14, 1, "rate-limited"), // 起動できなかった呼び出しは数えない
      attempt(14, 1, "dropped-shadow"),
    ]);
    // 起動は 6 つ（10 の回 1・2、11、12 の 2 つ、13）。空振りは 10 の回 2・11・12 の 1 つ・13 の 4 つ
    expect(await run(emptyLaunchRatio)).toEqual([
      { fires: 6, empty_fires: 4, unknown_fires: 0, open_fires: 0, empty_ratio: 4 / 6 },
    ]);
  });

  it("結果の分からない試み（result が NULL）も起動に数え、別に数を出す", async () => {
    await env.DB.batch([
      attempt(15, 1, null), // 落ちた試みと、結果を渡せた試み。1 つが取った → 空振りは 1
      attempt(15, 1),
      claimRow(15, 1, MIN),
      attempt(16, 1, null), // 結果が分からず、着手も無い → 空振り
    ]);
    expect(await run(emptyLaunchRatio)).toEqual([
      { fires: 3, empty_fires: 2, unknown_fires: 2, open_fires: 0, empty_ratio: 2 / 3 },
    ]);
  });

  it("まだ着手の期限の中にある起動は、割合に入れずに別に数える", async () => {
    const now = Date.now();
    await env.DB.batch([
      attempt(17, 1, "fired", "implement", now - MIN), // 1 分前に起動し、まだ何も起きていない → 期限の中
      attempt(18, 1, "fired", "implement", now - MIN), // 1 分前に起動し、その後に番が移った → 判定済み（空振り）
      transition(18, "ai", "human", "unready", now),
      attempt(19, 1, "fired", "implement", now - 20 * MIN), // 20 分前に起動 → 判定済み（空振り）
      attempt(20, 1, "fired", "implement", now - MIN), // 1 分前に起動して取った → 判定済み（着手あり）
      claimRow(20, 1, now),
    ]);
    expect(await run(emptyLaunchRatio)).toEqual([
      { fires: 3, empty_fires: 2, unknown_fires: 0, open_fires: 1, empty_ratio: 2 / 3 },
    ]);
  });

  it("影の間の「頼むはずだった」起動（director_actions）は数えない", async () => {
    await env.DB.batch([fire(10, 1, 0), claimLabel(10, MIN)]);
    expect(await run(emptyLaunchRatio)).toEqual([
      { fires: 0, empty_fires: 0, unknown_fires: 0, open_fires: 0, empty_ratio: null },
    ]);
  });

  it("起動が 0 件のときは、割合を NULL にする", async () => {
    expect(await run(emptyLaunchRatio)).toEqual([
      { fires: 0, empty_fires: 0, unknown_fires: 0, open_fires: 0, empty_ratio: null },
    ]);
  });
});

describe("問い合わせ: 起動の API の上限の余裕（1 時間ごと）", () => {
  const H = 60 * MIN;
  const base = Date.UTC(2026, 11, 16, 5, 0, 0);
  const call = (o: {
    result: string | null;
    at: number;
    httpStatus?: number | null;
    remaining?: number | null;
    headers?: string | null;
  }) =>
    env.DB.prepare(
      `INSERT INTO routine_fire_attempts
         (id, issue, run, job, result, http_status, called_at, rate_limit_headers, rate_limit_remaining)
       VALUES (?, 1, 1, 'implement', ?, ?, ?, ?, ?)`,
    ).bind(nextId(), o.result, o.httpStatus ?? null, o.at, o.headers ?? null, o.remaining ?? null);

  it("時間帯ごとの呼んだ数・起動・429・いちばん小さい残りを、新しい時間帯から返す（残りが全部 NULL なら NULL）", async () => {
    await env.DB.batch([
      // 05 時台: 起動 2（残り 9・3）、429 1（残り 0）、通信の失敗 1、結果の分からない試み（数えない）
      call({ result: "fired", httpStatus: 200, at: base + 1 * MIN, remaining: 9, headers: "{}" }),
      call({ result: "fired", httpStatus: 200, at: base + 20 * MIN, remaining: 3 }),
      call({ result: "rate-limited", httpStatus: 429, at: base + 59 * MIN, remaining: 0 }),
      call({ result: "error", at: base + 30 * MIN }),
      call({ result: null, at: base + 40 * MIN }),
      // 06 時台: 起動 1・やり直しても無駄な応答 1（呼んだ）。残りは返らない
      call({ result: "fired", httpStatus: 200, at: base + H }),
      call({ result: "fatal", httpStatus: 401, at: base + H + 5 * MIN }),
      // 07 時台: 呼ばずに決めたもの（設定の欠け・影で捨てた）だけ → 行に出ない
      call({ result: "fatal", at: base + 2 * H }),
      call({ result: "dropped-shadow", at: base + 2 * H + MIN }),
      // 08 時台: 429 だけ
      call({ result: "rate-limited", httpStatus: 429, at: base + 3 * H + 10 * MIN, remaining: 2 }),
    ]);
    expect(await run(fireRateLimit)).toEqual([
      { hour: "2026-12-16 08:00", calls: 1, fired: 0, rate_limited: 1, min_remaining: 2 },
      { hour: "2026-12-16 06:00", calls: 2, fired: 1, rate_limited: 0, min_remaining: null },
      { hour: "2026-12-16 05:00", calls: 4, fired: 2, rate_limited: 1, min_remaining: 0 },
    ]);
  });

  it("呼んだ試みが無ければ、行を返さない", async () => {
    expect(await run(fireRateLimit)).toEqual([]);
  });
});

describe("問い合わせ: 上限（429）で待った回数と長さ（日ごと・口ごと。Issue #201）", () => {
  const day = Date.UTC(2026, 11, 16);
  const attempt = (o: {
    result: string | null;
    at: number;
    port: string | null;
    retryAfter?: number | null;
  }) =>
    env.DB.prepare(
      `INSERT INTO routine_fire_attempts
         (id, issue, run, job, result, http_status, retry_after_seconds, called_at, port)
       VALUES (?, 1, 1, 'implement', ?, ?, ?, ?, ?)`,
    ).bind(
      nextId(),
      o.result,
      o.result === "rate-limited" ? 429 : null,
      o.retryAfter ?? null,
      o.at,
      o.port,
    );

  it("日ごと（UTC）・口ごとに、429 の回数と待つ長さの合計を返す。NULL の秒数は数えて合計から外し、NULL の口は 1 つにまとめる", async () => {
    await env.DB.batch([
      // 12-15 の最後のミリ秒（日の境目の手前）
      attempt({ result: "rate-limited", at: day - 1, port: "default", retryAfter: 60 }),
      // 12-16 の最初のミリ秒から
      attempt({ result: "rate-limited", at: day, port: "default", retryAfter: 120 }),
      attempt({ result: "rate-limited", at: day + 5 * MIN, port: "default", retryAfter: null }),
      attempt({ result: "rate-limited", at: day + 6 * MIN, port: "default#2", retryAfter: 300 }),
      attempt({
        result: "rate-limited",
        at: day + 7 * MIN,
        port: "login:dev-a/refine#2",
        retryAfter: 30,
      }),
      // 口を知らない古い行（2 つで 1 つのまとまり。秒数が全部 NULL のまとまりも作る）
      attempt({ result: "rate-limited", at: day + 8 * MIN, port: null, retryAfter: 45 }),
      attempt({ result: "rate-limited", at: day + 9 * MIN, port: null, retryAfter: null }),
      attempt({ result: "rate-limited", at: day - 2, port: "default#2", retryAfter: null }),
      // 429 でない行は数えない
      attempt({ result: "fired", at: day + 10 * MIN, port: "default" }),
      attempt({ result: "error", at: day + 11 * MIN, port: "default" }),
      attempt({ result: null, at: day + 12 * MIN, port: "default" }),
    ]);
    expect(await run(fireRateLimits)).toEqual([
      { day: "2026-12-16", port: "default", rate_limited: 2, wait_seconds: 120 },
      { day: "2026-12-16", port: "default#2", rate_limited: 1, wait_seconds: 300 },
      { day: "2026-12-16", port: "login:dev-a/refine#2", rate_limited: 1, wait_seconds: 30 },
      { day: "2026-12-16", port: null, rate_limited: 2, wait_seconds: 45 },
      { day: "2026-12-15", port: "default", rate_limited: 1, wait_seconds: 60 },
      { day: "2026-12-15", port: "default#2", rate_limited: 1, wait_seconds: null },
    ]);
  });

  it("429 を受けた行が無ければ、行を返さない", async () => {
    await env.DB.batch([attempt({ result: "fired", at: day, port: "default" })]);
    expect(await run(fireRateLimits)).toEqual([]);
  });
});

describe("問い合わせ: 合図から着手までの時間", () => {
  it("status:ready の出来事から、その Issue の回を取るまでの時間の中央値を出す", async () => {
    await env.DB.batch([
      // 着手まで 1 分・3 分・2 分・10 分
      ...githubEvent({ issue: 30, receivedAt: 0, label: "status:ready" }),
      claimRow(30, 1, 1 * MIN),
      ...githubEvent({ issue: 31, receivedAt: 0, label: "status:ready" }),
      claimRow(31, 1, 3 * MIN),
      ...githubEvent({ issue: 32, receivedAt: 0, label: "status:ready" }),
      claimRow(32, 1, 2 * MIN),
      claimRow(32, 1, 2 * MIN + 1, false), // 取れなかった /claim は結ばない
      ...githubEvent({ issue: 33, receivedAt: 0, label: "status:ready" }),
      claimRow(33, 2, 10 * MIN), // 出し直しの回で取った
      // まだ着手の記録が無い（取れなかった /claim だけ）
      ...githubEvent({ issue: 34, receivedAt: 0, label: "status:ready" }),
      claimRow(34, 1, 5 * MIN, false),
      // 2 回付けた Issue: 1 回めは次の合図より前に着手が無い。2 回めは 1 分
      ...githubEvent({ issue: 35, receivedAt: 0, label: "status:ready" }),
      ...githubEvent({ issue: 35, receivedAt: 10 * MIN, label: "status:ready" }),
      claimRow(35, 1, 11 * MIN),
      // status:ready 以外のラベル・外した出来事は数えない
      ...githubEvent({ issue: 36, receivedAt: 0, label: "status:in-progress" }),
      ...githubEvent({ issue: 36, receivedAt: 0, action: "unlabeled", label: "status:ready" }),
      // レビューの起こし直しの回を取ったのは、実装の着手ではない
      ...githubEvent({ issue: 37, receivedAt: 0, label: "status:ready" }),
      claimRow(37, 1, MIN, true, "rereview"),
    ]);
    // 合図は 8 つ・着手が出た 5 つ（1・3・2・10・1 分 → 中央値は 2 分）・まだ 3 つ（34 と 35 の 1 回めと 37）
    expect(await run(readyToLaunch)).toEqual([
      {
        ready_events: 8,
        launched: 5,
        not_yet_launched: 3,
        median_ms: 2 * MIN,
        max_ms: 10 * MIN,
        requested: 0,
        request_median_ms: null,
      },
    ]);
  });

  it("関門で起動を頼むまでの時間も出す（処理した時刻で数え、期限切れの起動は結ばない）", async () => {
    await env.DB.batch([
      ...githubEvent({ issue: 30, receivedAt: 0, label: "status:ready" }),
      fire(30, 1, 1 * MIN),
      ...githubEvent({ issue: 31, receivedAt: 0, label: "status:ready" }),
      // 出来事の時刻（at）は合図より前でも、処理した時刻（processed_at）で数える
      action({
        type: "fire",
        issue: 31,
        run: 1,
        job: "implement",
        reason: "gate",
        at: -MIN,
        processedAt: 4 * MIN,
      }),
      ...githubEvent({ issue: 34, receivedAt: 0, label: "status:ready" }),
      fire(34, 2, 5 * MIN, "expire"),
    ]);
    expect(await run(readyToLaunch)).toEqual([
      {
        ready_events: 3,
        launched: 0,
        not_yet_launched: 3,
        median_ms: null,
        max_ms: null,
        requested: 2,
        request_median_ms: 2.5 * MIN,
      },
    ]);
  });

  it("件数が偶数のときは、真ん中の 2 つの平均を出す", async () => {
    await env.DB.batch([
      ...githubEvent({ issue: 30, receivedAt: 0, label: "status:ready" }),
      claimRow(30, 1, 1 * MIN),
      ...githubEvent({ issue: 31, receivedAt: 0, label: "status:ready" }),
      claimRow(31, 1, 4 * MIN),
    ]);
    expect(await run(readyToLaunch)).toMatchObject([
      { ready_events: 2, launched: 2, not_yet_launched: 0, median_ms: 2.5 * MIN, max_ms: 4 * MIN },
    ]);
  });

  it("記録が 0 件のときは、件数 0・中央値 NULL の 1 行を返す", async () => {
    expect(await run(readyToLaunch)).toEqual([
      {
        ready_events: 0,
        launched: 0,
        not_yet_launched: 0,
        median_ms: null,
        max_ms: null,
        requested: 0,
        request_median_ms: null,
      },
    ]);
  });
});

describe("問い合わせ: 止まった理由の内訳", () => {
  it("人の番に移った理由ごとの件数と、知らせの種類ごとの件数を出す", async () => {
    await env.DB.batch([
      transition(1, "ai", "human", "expire", 0),
      transition(2, "outside", "human", "expire", 0),
      transition(3, "ai", "human", "blocked", 0),
      transition(4, "outside", "human", "review-changes", 0),
      transition(5, "outside", "human", "review-changes", 0),
      transition(6, "ai", "human", "review-changes", 0),
      transition(7, "waiting", "human", "unready", 0),
      transition(8, "ai", "outside", "pr-opened", 0), // 人の番ではない
      transition(9, "human", "waiting", "ready", 0), // 人の番から出る
      signal("alive"),
      signal("alive"),
      signal("alive"),
      signal("waiting"),
      signal("stop"),
      signal("stop"),
    ]);
    const rows = await run<{ source: string; reason: string; n: number }>(stopReasons);
    expect(rows.map(({ source, reason, n }) => ({ source, reason, n }))).toEqual([
      { source: "transition", reason: "review-changes", n: 3 },
      { source: "transition", reason: "expire", n: 2 },
      { source: "transition", reason: "blocked", n: 1 },
      { source: "transition", reason: "unready", n: 1 },
      { source: "signal", reason: "alive", n: 3 },
      { source: "signal", reason: "stop", n: 2 },
      { source: "signal", reason: "waiting", n: 1 },
      { source: "signal", reason: "denied", n: 0 },
      { source: "signal", reason: "end", n: 0 },
    ]);
  });

  it("行が 0 件でも、知らせの 5 つの種類は件数 0 で出る", async () => {
    const rows = await run<{ source: string; reason: string; n: number }>(stopReasons);
    expect(rows.map(({ source, reason, n }) => ({ source, reason, n }))).toEqual(
      ["alive", "denied", "end", "stop", "waiting"].map((reason) => ({
        source: "signal",
        reason,
        n: 0,
      })),
    );
  });
});

describe("問い合わせ: 取りこぼし", () => {
  const inbox = (
    id: string,
    issue: number,
    receivedAt: number,
    forwardedAt: number | null,
    o: { attempts?: number; skippedAt?: number } = {},
  ) =>
    env.DB.prepare(
      `INSERT INTO director_inbox (delivery_id, issue, event, received_at, forwarded_at, attempts, skipped_at)
       VALUES (?, ?, '{}', ?, ?, ?, ?)`,
    ).bind(id, issue, receivedAt, forwardedAt, o.attempts ?? 0, o.skippedAt ?? null);

  it("渡せていない出来事の数と、いちばん古いものを出す。あきらめたものは別に数える", async () => {
    await env.DB.batch([
      inbox("d1", 1, 5_000, null, { attempts: 2 }),
      inbox("d2", 2, 1_000, null), // いちばん古い
      inbox("d3", 3, 500, 600), // 渡せている
      inbox("d4", 4, 100, null, { attempts: 5, skippedAt: 900 }), // あきらめた（いちばん古いが pending に入れない）
    ]);
    const [row] = await run<Record<string, number | string | null>>(inboxBacklog);
    expect(row).toMatchObject({
      pending: 2,
      retrying: 1,
      skipped: 1,
      oldest_received_at: 1_000,
      oldest_delivery_id: "d2",
      oldest_issue: 2,
    });
    // 流した時刻（SQLite の now）との差。受けた時刻が 1970 年なので、今の時刻にほぼ等しい（この秒数の幅で確かめる）
    expect(row?.oldest_age_ms).toBeGreaterThan(Date.now() - 1_000 - 60_000);
    expect(row?.oldest_age_ms).toBeLessThan(Date.now() + 60_000);
  });

  it("同じ時刻のものは、配送の ID の小さい方をいちばん古いとする", async () => {
    await env.DB.batch([inbox("b", 2, 1_000, null), inbox("a", 1, 1_000, null)]);
    expect(await run(inboxBacklog)).toMatchObject([
      { pending: 2, oldest_delivery_id: "a", oldest_issue: 1 },
    ]);
  });

  it("渡せていないものが 0 件なら、数は 0 で、ほかは NULL", async () => {
    await env.DB.batch([inbox("d3", 3, 500, 600), inbox("d5", 5, 700, null, { skippedAt: 800 })]);
    expect(await run(inboxBacklog)).toEqual([
      {
        pending: 0,
        retrying: 0,
        skipped: 1,
        oldest_received_at: null,
        oldest_repository: null,
        oldest_delivery_id: null,
        oldest_issue: null,
        oldest_age_ms: null,
      },
    ]);
  });
});

/** 見直しの記録の 1 行（時刻は分）。既定は plan の読めた行。入れた順が、同じ時刻のときの並びになる */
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
  it("行が 0 件でも、done を除く 10 の状態の行を返す（件数 0・中央値は NULL）", async () => {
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
      // 見本の行は直に入れたので、リポジトリの列は既定の値（Issue #135）
      max_repository: maxIssue === null ? null : "",
      open_count: open,
    });
    expect(await run(planDurationsByPhase)).toEqual([
      row("refine-wait", null, 1, 3, 3, 12),
      row("refining", null, 1, 7, 7, 12),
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
  /** 見直しの記録の 1 行（engine の既定は plan） */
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

describe("queries/shadow-writes.sql（Issue #286）", () => {
  /** director_actions の 1 行（リポジトリ・影の印を選べる） */
  const directorAction = (o: {
    repository?: string;
    issue: number;
    type: "fire" | "label" | "ready";
    at: number;
    shadow?: 0 | 1;
  }) =>
    env.DB.prepare(
      `INSERT INTO director_actions
         (repository, id, issue, type, run, job, label_add, label_remove, pr, sha, shadow, reason, at, processed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'plan:implement-wait', ?, ?)`,
    ).bind(
      o.repository ?? "owner/a",
      nextId(),
      o.issue,
      o.type,
      o.type === "fire" ? 1 : null,
      o.type === "fire" ? "implement" : null,
      o.type === "label" ? JSON.stringify(["status:in-progress"]) : null,
      o.type === "label" ? JSON.stringify(["needs:help"]) : null,
      o.type === "ready" ? 7 : null,
      o.type === "ready" ? "abc" : null,
      o.shadow ?? 1,
      o.at,
      o.at,
    );
  /** plan_shadow の見直しの記録の 1 行（actions は JSON の配列） */
  const review = (o: {
    repository?: string;
    issue: number;
    at: number;
    actions: unknown[] | null;
    engine?: string;
  }) =>
    env.DB.prepare(
      `INSERT INTO plan_shadow (id, repository, issue, at, cause, outcome, api_calls, phase, wait, engine, actions)
       VALUES (?, ?, ?, ?, 'event', 'ok', 1, 'implement-wait', NULL, ?, ?)`,
    ).bind(
      nextId(),
      o.repository ?? "owner/a",
      o.issue,
      o.at,
      o.engine ?? "plan",
      o.actions === null ? null : JSON.stringify(o.actions),
    );

  it("director_actions の影の行と、plan_shadow のステータスの書き込みを、時刻の順に 1 行ずつ引く", async () => {
    await env.DB.batch([
      directorAction({ issue: 1, type: "fire", at: 10 }),
      directorAction({ issue: 1, type: "label", at: 10 }),
      directorAction({ issue: 2, type: "ready", at: 30 }),
      // live で送った行は引かない
      directorAction({ issue: 3, type: "fire", at: 5, shadow: 0 }),
      review({
        issue: 1,
        at: 20,
        actions: [
          { type: "fire", issue: 1, run: 1, job: "implement", pr: null, sha: null },
          { type: "labels", issue: 1, add: ["status:in-progress"], remove: [] },
          { type: "status", issue: 1, name: "In progress", category: "in-progress" },
        ],
      }),
      // ステータスの無い見直し・読めなかった見直し（actions が NULL）・plan 以外の記録は、行を出さない
      review({ issue: 2, at: 25, actions: [{ type: "close", issue: 2 }] }),
      review({ issue: 2, at: 26, actions: null }),
      review({
        issue: 2,
        at: 27,
        engine: "shadow",
        actions: [{ type: "status", issue: 2, name: "Done", category: "done" }],
      }),
    ]);

    expect(await run(shadowWrites)).toEqual([
      {
        repository: "owner/a",
        issue: 1,
        at: 10,
        kind: "fire",
        job: "implement",
        run: 1,
        label_add: null,
        label_remove: null,
        pr: null,
        sha: null,
        status_name: null,
        reason: "plan:implement-wait",
        source: "director_actions",
      },
      {
        repository: "owner/a",
        issue: 1,
        at: 10,
        kind: "label",
        job: null,
        run: null,
        label_add: '["status:in-progress"]',
        label_remove: '["needs:help"]',
        pr: null,
        sha: null,
        status_name: null,
        reason: "plan:implement-wait",
        source: "director_actions",
      },
      {
        repository: "owner/a",
        issue: 1,
        at: 20,
        kind: "status",
        job: null,
        run: null,
        label_add: null,
        label_remove: null,
        pr: null,
        sha: null,
        status_name: "In progress",
        reason: "event",
        source: "plan_shadow",
      },
      {
        repository: "owner/a",
        issue: 2,
        at: 30,
        kind: "ready",
        job: null,
        run: null,
        label_add: null,
        label_remove: null,
        pr: 7,
        sha: "abc",
        status_name: null,
        reason: "plan:implement-wait",
        source: "director_actions",
      },
    ]);
  });

  it("scope をリポジトリの名前に替えると、そのリポジトリの行だけを引く", async () => {
    await env.DB.batch([
      directorAction({ repository: "owner/a", issue: 1, type: "fire", at: 10 }),
      directorAction({ repository: "owner/b", issue: 1, type: "fire", at: 11 }),
      review({
        repository: "owner/b",
        issue: 1,
        at: 12,
        actions: [{ type: "status", issue: 1, name: "Todo", category: "todo" }],
      }),
    ]);
    const scoped = shadowWrites.replace("VALUES ('*')", "VALUES ('owner/b')");
    expect(scoped).not.toBe(shadowWrites);
    expect(
      (await run<{ repository: string; kind: string }>(scoped)).map((r) => [r.repository, r.kind]),
    ).toEqual([
      ["owner/b", "fire"],
      ["owner/b", "status"],
    ]);
  });

  it("span の since・until で、時間帯を絞れる", async () => {
    await env.DB.batch([
      directorAction({ issue: 1, type: "fire", at: 10 }),
      directorAction({ issue: 1, type: "fire", at: 20 }),
      review({
        issue: 1,
        at: 30,
        actions: [{ type: "status", issue: 1, name: "Todo", category: "todo" }],
      }),
    ]);
    const spanned = shadowWrites.replace("VALUES (0, 9223372036854775807)", "VALUES (15, 31)");
    expect(spanned).not.toBe(shadowWrites);
    expect((await run<{ at: number; kind: string }>(spanned)).map((r) => [r.at, r.kind])).toEqual([
      [20, "fire"],
      [30, "status"],
    ]);
  });
});
