import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import doubleLaunch from "../../queries/double-launch.sql?raw";
import emptyLaunchRatio from "../../queries/empty-launch-ratio.sql?raw";
import humanHolds from "../../queries/human-holds.sql?raw";
import inboxBacklog from "../../queries/inbox-backlog.sql?raw";
import phaseDurationsByTask from "../../queries/phase-durations-by-task.sql?raw";
import phaseDurations from "../../queries/phase-durations.sql?raw";
import readyToLaunch from "../../queries/ready-to-launch.sql?raw";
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
        oldest_delivery_id: null,
        oldest_issue: null,
        oldest_age_ms: null,
      },
    ]);
  });
});

describe("問い合わせ: 人待ちの理由ごとの戻り（Issue #126）", () => {
  const move = (issue: number, from: string, to: string, at: number, hold: string | null = null) =>
    env.DB.prepare(
      `INSERT INTO turn_transitions (id, issue, from_turn, to_turn, reason, run, at, hold)
       VALUES (?, ?, ?, ?, 'test', 1, ?, ?)`,
    ).bind(nextId(), issue, from, to, at, hold);

  it("理由ごとに、入った回数・戻った回数・終わった回数・まだ人の番の回数と、戻るまでの平均の分を出す", async () => {
    await env.DB.batch([
      // 1: 取り消しで人の番 → 30 分で Approve 待ちに戻る → もう一度取り消し → まだ人の番
      move(1, "outside", "human", 0, "halted"),
      move(1, "human", "outside", 30 * MIN),
      move(1, "outside", "human", 40 * MIN, "halted"),
      // 2: 取り消しで人の番 → 人の番のまま仕事が替わる（数えない）→ 90 分で待ちに戻る
      move(2, "outside", "human", 0, "halted"),
      move(2, "human", "human", 10 * MIN, "halted"),
      move(2, "human", "waiting", 90 * MIN),
      // 3: 問いで止まる → 閉じて終わり
      move(3, "ai", "human", 0, "answer"),
      move(3, "human", "done", 5 * MIN),
      // 4: 理由の列が無い前の行
      move(4, "outside", "human", 0),
    ]);
    expect(await run(humanHolds)).toEqual([
      {
        hold: "halted",
        entries: 3,
        returned: 2,
        finished: 0,
        still_human: 1,
        avg_return_minutes: 60,
      },
      {
        hold: "(unknown)",
        entries: 1,
        returned: 0,
        finished: 0,
        still_human: 1,
        avg_return_minutes: null,
      },
      {
        hold: "answer",
        entries: 1,
        returned: 0,
        finished: 1,
        still_human: 0,
        avg_return_minutes: null,
      },
    ]);
  });
});
