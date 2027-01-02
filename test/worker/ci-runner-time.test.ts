/**
 * CI の実行機の時間と、PR の CI の待ち時間（queries/ci-runner-time.sql）と、古いチェックをその合計に入れる仕事
 */
import { createScheduledController } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import ciRunnerTime from "../../queries/ci-runner-time.sql?raw";
import worker from "../../src/index.ts";
import { keepCheckTotals } from "../../src/reconcile/check-totals.ts";
import { COUNTED_CHECK, totalsUntil } from "../../src/reconcile/core/check-totals.ts";
import { MIN, run } from "./support/queries.ts";

const REPOSITORY = "owner/repo";
const DAY = 24 * 60 * MIN;
const WEEK = 7 * DAY;
/** 今の週の月曜（UTC）。1970-01-01 は木曜 */
const MONDAY = Math.floor((Date.now() + 3 * DAY) / WEEK) * WEEK - 3 * DAY;
const LAST = MONDAY - WEEK;
const day = (at: number) => new Date(at).toISOString().slice(0, 10);

const TABLES = [
  "pull_requests",
  "pr_revisions",
  "check_results",
  "check_day_totals",
  "check_first_ends",
  "check_totaled",
];
const clear = (tables: string[]) =>
  env.DB.batch(tables.map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await clear(TABLES);
});

const pull = (pr: number, headRef: string, merged: number | null, closed: number | null = merged) =>
  env.DB.prepare(
    "INSERT INTO pull_requests (repository, pr, head_ref, merged_at, closed_at) VALUES (?, ?, ?, ?, ?)",
  ).bind(REPOSITORY, pr, headRef, merged, closed);

const revision = (pr: number, sha: string, at: number) =>
  env.DB.prepare(
    "INSERT INTO pr_revisions (repository, pr, sha, seq, first_seen_at) VALUES (?, ?, ?, 1, ?)",
  ).bind(REPOSITORY, pr, sha, at);

let id = 0;
type Job = { conclusion?: string; app?: string | null; id?: number; unstarted?: true };

/** from から minutes 分かかったジョブ */
const job = (
  [pr, sha]: [number | null, string],
  name: string,
  [from, minutes]: [number, number],
  o: Job = {},
) =>
  env.DB.prepare(
    `INSERT INTO check_results (repository, id, pr, sha, name, app_slug, conclusion, started_at, completed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    REPOSITORY,
    o.id ?? ++id,
    pr,
    sha,
    name,
    o.app === undefined ? "github-actions" : o.app,
    o.conclusion ?? "success",
    o.unstarted ? null : from,
    from + minutes * MIN,
  );

const read = () => run(ciRunnerTime);

it("マージした PR 1 件あたりの時間を、PR の分と列の試しの分に分け、版の PR とマージしていない PR を入れない", async () => {
  const at = LAST + DAY;
  await env.DB.batch([
    pull(1, "claude/issue-1", at),
    // 前の版・取り消したジョブの時間も入る
    job([1, "a"], "check-static", [at, 2], { conclusion: "cancelled" }),
    job([1, "b"], "Dynamic CI", [at, 1]),
    job([1, "b"], "check-worker-1", [at, 4]),
    job([1, "b"], "check", [at, 1]),
    job([1, "b"], "sonar", [at, 2]),
    // ci.yml のジョブでないもの・飛ばしたジョブ（終わりが始まりより先のことがある）
    job([1, "b"], "pr-title", [at, 50]),
    job([1, "b"], "check-static", [at, 50], { app: "other" }),
    job([1, "b"], "sonar", [at, -1], { conclusion: "skipped" }),
    pull(2, "feature", at),
    job([2, "c"], "check-node", [at, 5]),
    pull(3, "mergify/merge-queue/x", null, at),
    job([3, "d"], "check-static", [at, 6]),
    pull(4, "trunk-merge/y", null, at),
    job([4, "e"], "check-static", [at, 3]),
    pull(5, "release-please--main", at),
    job([5, "f"], "check-static", [at, 70]),
    pull(6, "abandoned", null, at),
    job([6, "g"], "check-static", [at, 80]),
  ]);
  expect(await read()).toEqual([
    {
      repository: REPOSITORY,
      week: day(LAST),
      merged_prs: 2,
      pr_minutes_per_merged: 7.5,
      queue_minutes_per_merged: 4.5,
      pr_minutes: 15,
      queue_minutes: 9,
      queue_trials: 2,
      waited: 0,
      wait_p50_s: null,
      wait_p95_s: null,
      no_check: 0,
    },
  ]);
});

it("待ち時間は版を見てから最初の check の合否まで。check の無い版は別に数え、列の試しと版の PR は入れない", async () => {
  const at = LAST + DAY;
  await env.DB.batch([
    pull(1, "claude/issue-1", null),
    ...[10, 2, 4, 3].flatMap((minutes, n) => [
      revision(1, `s${n}`, at),
      // 実行機を待った 1 分も入る
      job([1, `s${n}`], "check", [at + MIN, minutes - 1]),
    ]),
    job([1, "s0"], "check", [at + 30 * MIN, 5]),
    revision(1, "cancelled", at),
    job([1, "cancelled"], "check", [at, 1], { conclusion: "cancelled" }),
    revision(1, "none", at),
    pull(2, "mergify/merge-queue/x", null),
    revision(2, "q", at),
    job([2, "q"], "check", [at, 99]),
    pull(3, "release-please--main", null),
    revision(3, "r", at),
    pull(4, "trunk-merge/x", null),
    revision(4, "t", at),
    job([4, "t"], "check", [at, 99]),
  ]);
  expect(await read()).toMatchObject([
    // 2・3・4・10 分
    { merged_prs: 0, waited: 4, wait_p50_s: 210, wait_p95_s: 600, no_check: 2 },
  ]);
});

it("95 パーセンタイルは、小さい順に並べて 95% に届く最初の値", async () => {
  const at = LAST + DAY;
  await env.DB.batch([
    pull(1, "feature", null),
    ...Array.from({ length: 21 }, (_, n) => [
      revision(1, `s${n}`, at),
      job([1, `s${n}`], "check", [at, n + 1], { conclusion: "failure" }),
    ]).flat(),
  ]);
  expect(await read()).toMatchObject([{ waited: 21, wait_p50_s: 11 * 60, wait_p95_s: 20 * 60 }]);
});

it("週は UTC の月曜で分け、8 週より前は読まない。マージの無い週は 1 件あたりを NULL にする", async () => {
  await env.DB.batch([
    pull(1, "feature", MONDAY),
    job([1, "a"], "check-static", [LAST, 3]),
    pull(2, "mergify/merge-queue/x", null, MONDAY - 1),
    job([2, "b"], "check-static", [LAST, 4]),
    pull(3, "oldest", MONDAY - 7 * WEEK),
    pull(4, "too-old", MONDAY - 7 * WEEK - 1),
  ]);
  expect(await read()).toMatchObject([
    { week: day(MONDAY), merged_prs: 1, pr_minutes_per_merged: 3, queue_minutes_per_merged: 0 },
    { week: day(LAST), merged_prs: 0, queue_minutes: 4, queue_minutes_per_merged: null },
    { week: day(MONDAY - 7 * WEEK), merged_prs: 1, pr_minutes_per_merged: 0 },
  ]);
});

describe("30 日たったチェックの合計", () => {
  const NOW = Date.now();
  const UNTIL = totalsUntil(NOW);
  /** 境目の前だが、8 週の中 */
  const OLD = UNTIL - 5 * DAY;
  const RECENT = UNTIL + 5 * DAY;
  const A: [number, string] = [1, "a"];

  const sample = () => {
    id = 0;
    return env.DB.batch([
      // 版がいくつもあり、チェックが境目をまたぐ PR
      pull(1, "claude/issue-1", RECENT + DAY),
      revision(1, "a", OLD),
      job(A, "check-static", [OLD, 3]),
      // 流し直し。ID の小さいほうが、後に終わる
      job(A, "check", [OLD + 6 * MIN, 1]),
      job(A, "check", [OLD + 4 * MIN, 1]),
      // 境目ちょうどまでと、その 1 ミリ秒後
      revision(1, "b", UNTIL - 2 * MIN),
      job([1, "b"], "Dynamic CI", [UNTIL - 2 * MIN, 2]),
      job([1, "b"], "check", [UNTIL - MIN + 1, 1]),
      revision(1, "c", RECENT),
      job([1, "c"], "check", [RECENT, 4]),
      // 流し直しが境目をまたぐ
      revision(1, "d", UNTIL - 9 * MIN),
      job([1, "d"], "check", [UNTIL - 3 * MIN, 1]),
      job([1, "d"], "check", [UNTIL, 1]),
      revision(1, "none", OLD),
      job([1, "none"], "check", [OLD, 1], { conclusion: "cancelled" }),
      // 時間が 0 になる行
      job(A, "sonar", [OLD, 30], { unstarted: true }),
      job(A, "sonar", [OLD, -4], { conclusion: "skipped" }),
      // 数えない行
      job(A, "check", [OLD, 2], { app: null }),
      job(A, "pr-title", [OLD, 50]),
      job(A, "check", [OLD, 2], { app: "other" }),
      job([null, "main"], "check", [OLD, 50]),
      // 30 日より前に済んだ PR
      pull(2, "feature", OLD + DAY),
      revision(2, "f", OLD),
      job([2, "f"], "check", [OLD, 6]),
      job([2, "f"], "check-node", [OLD - DAY, 8]),
      pull(3, "mergify/merge-queue/x", null, OLD + DAY),
      job([3, "q"], "check-static", [OLD, 11]),
      pull(4, "trunk-merge/y", null, RECENT),
      job([4, "r"], "check-static", [OLD, 13]),
      job([4, "r"], "check-static", [RECENT - DAY, 17]),
    ]);
  };
  const TOTALED = [1, 2, 3, 4, 7, 9, 10, 11, 16, 17, 18, 19];

  const totals = async () => ({
    days: await run("SELECT pr, day, ms FROM check_day_totals ORDER BY pr, day"),
    firsts: await run("SELECT pr, sha, completed_at AS at FROM check_first_ends ORDER BY pr, sha"),
    ids: (await run<{ id: number }>("SELECT id FROM check_totaled ORDER BY id")).map((r) => r.id),
  });
  /** docs/design/records.md の「CI の時間の合計」が許す行を、全部消す */
  const removeOld = async () => {
    await run(`DELETE FROM check_results WHERE completed_at <= ${UNTIL}
      AND (id IN (SELECT id FROM check_totaled) OR ${COUNTED_CHECK} IS NOT TRUE)`);
    expect(await run(`SELECT id FROM check_results WHERE completed_at <= ${UNTIL}`)).toEqual([]);
  };

  it("入れた後も、30 日より前の行を消した後も、8 週の答えが変わらない", async () => {
    await sample();
    const before = await read();
    const sum = (key: string) => before.reduce((n, row) => n + Number(row[key]), 0);
    // どれも 0 なら、変わらなくて当たり前なので、見本が答えに出ていることを先に見る
    expect(["pr_minutes", "queue_minutes", "waited", "no_check"].map(sum)).toEqual([29, 41, 5, 1]);

    await keepCheckTotals(env, NOW);
    expect((await totals()).ids).toEqual(TOTALED);
    expect(await read(), "合計と生の行が両方ある間").toEqual(before);
    await removeOld();
    expect(await read(), "古い行を消した後").toEqual(before);
  });

  it("日（UTC）と PR ごとに足し、版ごとに最初の合否のある check の終わりを残す", async () => {
    const midnight = Date.UTC(2026, 0, 2);
    await env.DB.batch([
      job(A, "check", [midnight - 2 * MIN, 2]),
      job(A, "sonar", [midnight - 3 * MIN - 1, 3]),
      job(A, "check", [midnight - DAY, 0]),
    ]);
    await keepCheckTotals(env, NOW);
    expect(await totals()).toMatchObject({
      days: [
        { pr: 1, day: "2026-01-01", ms: 3 * MIN },
        { pr: 1, day: "2026-01-02", ms: 2 * MIN },
      ],
      firsts: [{ pr: 1, sha: "a", at: midnight - DAY }],
    });
  });

  it("2 回流しても、途中の batch で落ちてやり直しても、数が変わらない", async () => {
    await sample();
    await keepCheckTotals(env, NOW);
    const once = await totals();
    await keepCheckTotals(env, NOW);
    expect(await totals(), "2 回め").toEqual(once);

    await clear(["check_day_totals", "check_first_ends", "check_totaled"]);
    let calls = 0;
    const broken = env.DB.prepare("INSERT INTO check_totaled (id) VALUES (1), (1)");
    const failing = {
      prepare: (sql: string) => env.DB.prepare(sql),
      batch: (all: D1PreparedStatement[]) => env.DB.batch(++calls === 2 ? [...all, broken] : all),
    } as unknown as D1Database;
    const limits = { rows: 5, batches: 9 };
    await expect(keepCheckTotals({ DB: failing }, NOW, limits)).rejects.toThrow();
    expect((await totals()).ids, "落ちた batch は残らない").toEqual(TOTALED.slice(0, 5));
    await keepCheckTotals(env, NOW, limits);
    expect(await totals(), "やり直した後").toEqual(once);
  });

  it("1 回の上限で止まり、残りは次の回が続ける。その間も答えは変わらない", async () => {
    await sample();
    const before = await read();
    await keepCheckTotals(env, NOW, { rows: 2, batches: 3 });
    expect((await totals()).ids).toEqual(TOTALED.slice(0, 6));
    expect(await read()).toEqual(before);
    await keepCheckTotals(env, NOW);
    expect((await totals()).ids).toEqual(TOTALED);
  });

  it("遅れて届いた古い行は次の回で 1 回だけ足し、消した行がもう一度入っても増えない", async () => {
    await sample();
    await keepCheckTotals(env, NOW);
    await removeOld();
    // 前に入れた check より先に終わっていた分
    const late = job(A, "check", [OLD + 2 * MIN, 2], { id: 99 });
    await late.run();
    const counted = await read();
    await keepCheckTotals(env, NOW);
    const after = await totals();
    expect(after.ids).toEqual([...TOTALED, 99]);
    expect(after.firsts).toContainEqual({ pr: 1, sha: "a", at: OLD + 4 * MIN });
    expect(await read(), "入れる前と後").toEqual(counted);

    await removeOld();
    await env.DB.batch([late, job(A, "check", [OLD + 6 * MIN, 1], { id: 2 })]);
    expect(await read(), "入り直した行は数えない").toEqual(counted);
    await keepCheckTotals(env, NOW);
    expect(await totals()).toEqual(after);
  });

  it("毎時の仕事のうち UTC の 0 時の回だけが入れ、落ちても、記録して終わりまで進む", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(Response.json([])));
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const hourly = (hour: number, db = env.DB) => {
      const scheduledTime = new Date(Date.UTC(2027, 0, 31, hour));
      const controller = createScheduledController({ scheduledTime, cron: "0 * * * *" });
      return worker.scheduled(controller, { ...env, DB: db });
    };
    await job(A, "check", [Date.UTC(2026, 11, 1), 1], { id: 1 }).run();
    const broken = new Proxy(env.DB, {
      get: (db, key) => {
        if (key === "prepare")
          return (sql: string) => db.prepare(sql.replace("INTO check_totaled", "INTO no_table"));
        const value: unknown = Reflect.get(db, key);
        return typeof value === "function" ? value.bind(db) : value;
      },
    });
    await hourly(0, broken);
    expect(errors).toHaveBeenCalledWith("CI の時間の合計を足せませんでした", expect.any(Error));
    await hourly(1);
    expect(await totals()).toEqual({ days: [], firsts: [], ids: [] });
    await hourly(0);
    expect((await totals()).ids).toEqual([1]);
  });
});
