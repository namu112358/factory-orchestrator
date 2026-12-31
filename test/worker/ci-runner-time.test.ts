/**
 * CI の実行機の時間と、PR の CI の待ち時間（queries/ci-runner-time.sql）
 */
import { env } from "cloudflare:workers";
import { afterEach, expect, it } from "vitest";

import ciRunnerTime from "../../queries/ci-runner-time.sql?raw";
import { MIN, run } from "./support/queries.ts";

const REPOSITORY = "owner/repo";
const DAY = 24 * 60 * MIN;
const WEEK = 7 * DAY;
/** 今の週の月曜（UTC）。1970-01-01 は木曜 */
const MONDAY = Math.floor((Date.now() + 3 * DAY) / WEEK) * WEEK - 3 * DAY;
const LAST = MONDAY - WEEK;
const day = (at: number) => new Date(at).toISOString().slice(0, 10);

const TABLES = ["pull_requests", "pr_revisions", "check_results"];
afterEach(() => env.DB.batch(TABLES.map((table) => env.DB.prepare(`DELETE FROM ${table}`))));

const pull = (pr: number, headRef: string, merged: number | null, closed: number | null = merged) =>
  env.DB.prepare(
    "INSERT INTO pull_requests (repository, pr, head_ref, merged_at, closed_at) VALUES (?, ?, ?, ?, ?)",
  ).bind(REPOSITORY, pr, headRef, merged, closed);

const revision = (pr: number, sha: string, at: number) =>
  env.DB.prepare(
    "INSERT INTO pr_revisions (repository, pr, sha, seq, first_seen_at) VALUES (?, ?, ?, 1, ?)",
  ).bind(REPOSITORY, pr, sha, at);

let id = 0;
type Job = { conclusion?: string; app?: string };

/** from から minutes 分かかったジョブ */
const job = (
  [pr, sha]: [number, string],
  name: string,
  [from, minutes]: [number, number],
  o: Job = {},
) =>
  env.DB.prepare(
    `INSERT INTO check_results (repository, id, pr, sha, name, app_slug, conclusion, started_at, completed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    REPOSITORY,
    ++id,
    pr,
    sha,
    name,
    o.app ?? "github-actions",
    o.conclusion ?? "success",
    from,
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
