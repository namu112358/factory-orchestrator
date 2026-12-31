/**
 * 手元の検査と CI の答えの食い違い（queries/local-ci-mismatches.sql）
 */
import { env } from "cloudflare:workers";
import { afterEach, expect, it } from "vitest";

import mismatches from "../../queries/local-ci-mismatches.sql?raw";
import { MIN, run } from "./support/queries.ts";

const REPOSITORY = "owner/repo";
/** 問い合わせは、今から 14 日の内の記録だけを読む */
const START = Date.now() - 24 * 60 * MIN;
const SHARDS = ["check-worker-1", "check-worker-2", "check-worker-3"];

const TABLES = ["local_ci_checks", "check_results", "findings", "finding_reads"];
afterEach(() => env.DB.batch(TABLES.map((table) => env.DB.prepare(`DELETE FROM ${table}`))));

type Local = { check?: string; jobs?: string[]; minute?: number; pr?: number };

const local = (head: string, verdict: "pass" | "fail" | "void", o: Local = {}) =>
  env.DB.prepare(
    `INSERT INTO local_ci_checks (repository, head, check_id, at, clone, pr, base, complete, verdict,
       reasons, duration_ms, tools, jobs, received_at)
     VALUES (?, ?, ?, ?, 'clone', ?, ?, 1, ?, '[]', 1, '[]', ?, 0)`,
  ).bind(
    REPOSITORY,
    head,
    o.check ?? "lint",
    START + (o.minute ?? 0) * MIN,
    o.pr ?? 1,
    `base-${head}`,
    verdict,
    JSON.stringify(o.jobs ?? ["check-static"]),
  );

let id = 0;
type Ci = { job?: string; minute?: number; read?: boolean };

/** CI のジョブ 1 つ。failed は「落ちた検査」の注釈に出た検査の id */
const ci = (sha: string, conclusion: string, failed: string[] = [], o: Ci = {}) => {
  id += 1;
  const at = START + (o.minute ?? 5) * MIN;
  const statements = [
    env.DB.prepare(
      `INSERT INTO check_results (repository, id, pr, sha, name, app_slug, conclusion, started_at, completed_at)
       VALUES (?, ?, 1, ?, ?, 'github-actions', ?, ?, ?)`,
    ).bind(REPOSITORY, id, sha, o.job ?? "check-static", conclusion, at - MIN, at),
    ...failed.map((tool, n) =>
      env.DB.prepare(
        `INSERT INTO findings (repository, source, id, pr, tool, kind, sha, stops, url, at)
         VALUES (?, 'ci', ?, 1, ?, 'failed', ?, 1, 'x', ?)`,
      ).bind(REPOSITORY, `${id}:${n}`, tool, sha, at),
    ),
  ];
  if (conclusion === "failure" && o.read !== false)
    statements.push(
      env.DB.prepare(
        "INSERT INTO finding_reads (repository, source, subject) VALUES (?, 'ci', ?)",
      ).bind(REPOSITORY, id),
    );
  return statements;
};

const NONE = {
  compared: 0,
  compared_prs: 0,
  both_pass: 0,
  both_fail: 0,
  local_pass_ci_fail: 0,
  local_fail_ci_pass: 0,
  void: 0,
  not_compared: 0,
};

const read = async () =>
  (await run<{ mismatches: string }>(mismatches)).map((row) => ({
    ...row,
    mismatches: JSON.parse(row.mismatches) as unknown,
  }));

it("両方合格・手元だけ合格・CI だけ合格・両方不合格・CI が途中・版の違いを分けて数え、食い違った commit と土台を出す", async () => {
  await env.DB.batch([
    local("both", "pass"),
    ...ci("both", "success"),
    local("missed", "pass", { minute: 1, pr: 2 }),
    // 同じジョブの別の検査が落ちても、この検査の答えは変わらない
    ...ci("missed", "failure", ["typecheck", "lint"]),
    local("strict", "fail", { pr: 2 }),
    ...ci("strict", "failure", ["typecheck"]),
    local("broken", "fail"),
    ...ci("broken", "failure", ["lint"]),
    local("running", "pass", { pr: 3 }),
    local("version", "void"),
    ...ci("version", "failure", ["lint"]),
  ]);
  expect(await read()).toEqual([
    {
      repository: REPOSITORY,
      check_id: "lint",
      compared: 4,
      compared_prs: 2,
      both_pass: 1,
      both_fail: 1,
      local_pass_ci_fail: 1,
      local_fail_ci_pass: 1,
      void: 1,
      not_compared: 1,
      mismatches: [
        { kind: "local_pass_ci_fail", commit: "missed", pr: 2, base: "base-missed" },
        { kind: "local_fail_ci_pass", commit: "strict", pr: 2, base: "base-strict" },
      ],
    },
  ]);
});

it("分けて流すジョブは 1 つの検査として数え、合格はそろってから、不合格は 1 つでも落ちていれば決める", async () => {
  const test = { check: "test-worker", jobs: SHARDS };
  const shards = (sha: string, jobs: string[]) =>
    jobs.flatMap((job) => ci(sha, "success", [], { job }));
  await env.DB.batch([
    local("all", "pass", test),
    ...shards("all", SHARDS),
    local("lacking", "pass", test),
    ...shards("lacking", SHARDS.slice(1)),
    local("one-failed", "pass", test),
    ...shards("one-failed", SHARDS.slice(2)),
    ...ci("one-failed", "failure", ["test-worker"], { job: "check-worker-1" }),
  ]);
  expect(await read()).toMatchObject([
    {
      ...NONE,
      check_id: "test-worker",
      compared: 2,
      compared_prs: 1,
      both_pass: 1,
      local_pass_ci_fail: 1,
      not_compared: 1,
    },
  ]);
});

it.each([
  ["注釈をまだ読んでいない失敗", () => ci("x", "failure", [], { read: false })],
  ["用意（install）で落ちた", () => ci("x", "failure", ["install", "lint"])],
  ["落ちた検査の行が無い失敗", () => ci("x", "failure")],
  ["飛ばした", () => ci("x", "skipped")],
  ["取り消した", () => ci("x", "cancelled")],
])("%sジョブは、合格にも食い違いにもせず、比べなかったに入れる", async (_, job) => {
  await env.DB.batch([local("x", "pass"), ...job()]);
  expect(await read()).toMatchObject([{ ...NONE, not_compared: 1, mismatches: [] }]);
});

it("CI の流し直しは最初の合否で、手元の流し直しは void を除いた最後の合否で数える", async () => {
  await env.DB.batch([
    local("flaky", "pass"),
    ...ci("flaky", "cancelled", [], { minute: 4 }),
    ...ci("flaky", "success", [], { minute: 9 }),
    ...ci("flaky", "failure", ["lint"], { minute: 6 }),
    local("fixed", "fail"),
    local("fixed", "pass", { minute: 1 }),
    local("fixed", "void", { minute: 2 }),
    ...ci("fixed", "success"),
  ]);
  expect(await read()).toMatchObject([
    {
      ...NONE,
      compared: 2,
      compared_prs: 1,
      both_pass: 1,
      local_pass_ci_fail: 1,
      mismatches: [{ commit: "flaky" }],
    },
  ]);
});

it("ジョブの名前の無い検査は比べず、14 日より前の記録は読まない", async () => {
  await env.DB.batch([
    local("x", "pass", { jobs: [] }),
    local("old", "pass", { minute: -14 * 24 * 60 }),
    ...ci("old", "success"),
  ]);
  expect(await read()).toMatchObject([{ ...NONE, not_compared: 1 }]);
});
