import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import doubleLaunch from "../../queries/double-launch.sql?raw";
import emptyLaunchRatio from "../../queries/empty-launch-ratio.sql?raw";
import fireRateLimit from "../../queries/fire-rate-limit.sql?raw";
import fireRateLimits from "../../queries/fire-rate-limits.sql?raw";
import inboxBacklog from "../../queries/inbox-backlog.sql?raw";
import readyToLaunch from "../../queries/ready-to-launch.sql?raw";
import stopReasons from "../../queries/stop-reasons.sql?raw";
import {
  clearQueryTables,
  MIN,
  run,
  nextId,
  transition,
  githubEvent,
  action,
  fire,
  claimLabel,
  claimRow,
  attempt,
  signal,
} from "./support/queries";

clearQueryTables();

describe("問い合わせ: 二重の着手の数", () => {
  it("同じ Issue の同じ回を 2 つ以上が取った組を数え、重なりの跡（帰した呼び出し・2 回めの起動・依頼の重なり）も数える", async () => {
    await env.DB.batch([
      claimRow(20, 1, 0), // Issue 20 の回 1 は 3 つが取った（オーケストレーターの誤りがあったときの形）
      claimRow(20, 1, MIN),
      claimRow(20, 1, 2 * MIN),
      claimRow(20, 2, 3 * MIN), // 回 2 は 1 つだけ
      claimRow(21, 1, 0, true, { job: "rereview" }), // Issue 21 の回 1 は 2 つ（仕事は分けない）
      claimRow(21, 1, MIN, true, { job: "rereview" }),
      claimRow(22, 1, 0), // Issue 22 は 1 つが取り、後の 2 つは帰した
      claimRow(22, 1, MIN, false),
      claimRow(22, 1, MIN, false),
      claimRow(23, 1, 0, false), // 取れた呼び出しの無い回の「取れない」は、帰した数に入れない
      claimRow(28, 1, 0, true, { job: "fix", sessionId: "session-a" }), // 同じセッションの呼び直しは、取れても 1 つ
      claimRow(28, 1, 6000, true, { job: "fix", sessionId: "session-a" }),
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
  const attemptAt = (o: {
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
      attemptAt({ result: "rate-limited", at: day - 1, port: "default", retryAfter: 60 }),
      // 12-16 の最初のミリ秒から
      attemptAt({ result: "rate-limited", at: day, port: "default", retryAfter: 120 }),
      attemptAt({ result: "rate-limited", at: day + 5 * MIN, port: "default", retryAfter: null }),
      attemptAt({ result: "rate-limited", at: day + 6 * MIN, port: "default#2", retryAfter: 300 }),
      attemptAt({
        result: "rate-limited",
        at: day + 7 * MIN,
        port: "login:dev-a/refine#2",
        retryAfter: 30,
      }),
      // 口を知らない古い行（2 つで 1 つのまとまり。秒数が全部 NULL のまとまりも作る）
      attemptAt({ result: "rate-limited", at: day + 8 * MIN, port: null, retryAfter: 45 }),
      attemptAt({ result: "rate-limited", at: day + 9 * MIN, port: null, retryAfter: null }),
      attemptAt({ result: "rate-limited", at: day - 2, port: "default#2", retryAfter: null }),
      // 429 でない行は数えない
      attemptAt({ result: "fired", at: day + 10 * MIN, port: "default" }),
      attemptAt({ result: "error", at: day + 11 * MIN, port: "default" }),
      attemptAt({ result: null, at: day + 12 * MIN, port: "default" }),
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
    await env.DB.batch([attemptAt({ result: "fired", at: day, port: "default" })]);
    expect(await run(fireRateLimits)).toEqual([]);
  });
});

describe("問い合わせ: 合図から着手までの時間", () => {
  it("next:implement（前の名前の status:ready も）の出来事から、その Issue の回を取るまでの時間の中央値を出す", async () => {
    await env.DB.batch([
      // 着手まで 1 分・3 分・2 分・10 分
      ...githubEvent({ issue: 30, receivedAt: 0, label: "next:implement" }),
      claimRow(30, 1, 1 * MIN),
      // 改名の前に残った行
      ...githubEvent({ issue: 31, receivedAt: 0, label: "status:ready" }),
      claimRow(31, 1, 3 * MIN),
      ...githubEvent({ issue: 32, receivedAt: 0, label: "next:implement" }),
      claimRow(32, 1, 2 * MIN),
      claimRow(32, 1, 2 * MIN + 1, false), // 取れなかった /claim は結ばない
      ...githubEvent({ issue: 33, receivedAt: 0, label: "next:implement" }),
      claimRow(33, 2, 10 * MIN), // 出し直しの回で取った
      // まだ着手の記録が無い（取れなかった /claim だけ）
      ...githubEvent({ issue: 34, receivedAt: 0, label: "next:implement" }),
      claimRow(34, 1, 5 * MIN, false),
      // 2 回付けた Issue: 1 回めは次の合図より前に着手が無い。2 回めは 1 分
      ...githubEvent({ issue: 35, receivedAt: 0, label: "next:implement" }),
      ...githubEvent({ issue: 35, receivedAt: 10 * MIN, label: "next:implement" }),
      claimRow(35, 1, 11 * MIN),
      // 合図のラベル以外・外した出来事は数えない
      ...githubEvent({ issue: 36, receivedAt: 0, label: "state:working" }),
      ...githubEvent({ issue: 36, receivedAt: 0, action: "unlabeled", label: "next:implement" }),
      // レビューの起こし直しの回を取ったのは、実装の着手ではない
      ...githubEvent({ issue: 37, receivedAt: 0, label: "next:implement" }),
      claimRow(37, 1, MIN, true, { job: "rereview" }),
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
      ...githubEvent({ issue: 30, receivedAt: 0, label: "next:implement" }),
      fire(30, 1, 1 * MIN),
      ...githubEvent({ issue: 31, receivedAt: 0, label: "next:implement" }),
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
      ...githubEvent({ issue: 34, receivedAt: 0, label: "next:implement" }),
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
      ...githubEvent({ issue: 30, receivedAt: 0, label: "next:implement" }),
      claimRow(30, 1, 1 * MIN),
      ...githubEvent({ issue: 31, receivedAt: 0, label: "next:implement" }),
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
