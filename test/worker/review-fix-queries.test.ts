import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import reviewFixByIssue from "../../queries/review-fix-by-issue.sql?raw";

// 問い合わせは queries/review-fix-by-issue.sql をそのまま流す（ここには書き写さない）。期待の値は、下の見本の行から手で計算したもの。
// 移る間の一意の索引（migrations/0025_repository.sql の *_single）があるので、別のリポジトリの行でも pr・(pr, sha)・(issue, run) は重ねない。
const A = "owner/a";
const B = "owner/b";

type Row = {
  repository: string;
  issue: number;
  revisions: number;
  blocking_total: number | null;
  nonblocking_total: number | null;
  reviewed_revisions: number;
  unparsed_reviews: number;
  additions: number | null;
  deletions: number | null;
  changed_files: number | null;
  sized_revisions: number;
  last_additions: number | null;
  last_deletions: number | null;
  last_changed_files: number | null;
  fix_runs: number;
  ci_failures: number;
  ci_failed_revisions: number;
};

const query = async (): Promise<Row[]> =>
  (await env.DB.prepare(reviewFixByIssue).all<Row>()).results;

beforeEach(async () => {
  await env.DB.batch(
    ["pr_revisions", "reviews", "check_results", "pull_requests", "runs"].map((table) =>
      env.DB.prepare(`DELETE FROM ${table}`),
    ),
  );
});

let nextId = 0;

const pullRequest = (repository: string, pr: number, issue: number) =>
  env.DB.prepare("INSERT INTO pull_requests (repository, pr, issue) VALUES (?, ?, ?)").bind(
    repository,
    pr,
    issue,
  );

/** PR の版。size は [additions, deletions, changed_files]（分からなければ null） */
const revision = (o: {
  repository: string;
  pr: number;
  sha: string;
  seq: number;
  issue: number;
  at: number;
  size: [number, number, number] | null;
}) =>
  env.DB.prepare(
    `INSERT INTO pr_revisions
       (repository, pr, sha, seq, issue, run, additions, deletions, changed_files, first_seen_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
  ).bind(
    o.repository,
    o.pr,
    o.sha,
    o.seq,
    o.issue,
    o.size?.[0] ?? null,
    o.size?.[1] ?? null,
    o.size?.[2] ?? null,
    o.at,
  );

/** Pullfrog のレビュー。parsed = 0 のときは件数を NULL にする */
const review = (
  repository: string,
  pr: number,
  sha: string,
  counts: [number, number] | "unparsed",
  at = 0,
) =>
  env.DB.prepare(
    `INSERT INTO reviews
       (repository, id, pr, sha, reviewer, reviewer_kind, state, blocking_count, nonblocking_count, parsed, submitted_at)
     VALUES (?, ?, ?, ?, 'pullfrog[bot]', 'pullfrog', 'commented', ?, ?, ?, ?)`,
  ).bind(
    repository,
    ++nextId,
    pr,
    sha,
    counts === "unparsed" ? null : counts[0],
    counts === "unparsed" ? null : counts[1],
    counts === "unparsed" ? 0 : 1,
    at,
  );

/** チェックの結果。既定は CI の check */
const check = (
  repository: string,
  pr: number,
  sha: string,
  conclusion: string,
  o: { name?: string; appSlug?: string } = {},
) =>
  env.DB.prepare(
    `INSERT INTO check_results (repository, id, pr, sha, name, app_slug, conclusion, started_at, completed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
  ).bind(
    repository,
    ++nextId,
    pr,
    sha,
    o.name ?? "check",
    o.appSlug ?? "github-actions",
    conclusion,
    nextId,
  );

const runRow = (repository: string, issue: number, run: number, job: string) =>
  env.DB.prepare("INSERT INTO runs (repository, issue, run, job) VALUES (?, ?, ?, ?)").bind(
    repository,
    issue,
    run,
    job,
  );

describe("queries/review-fix-by-issue.sql", () => {
  it("版・指摘・直しの回・CI の失敗・大きさを Issue 1 行に並べる", async () => {
    await env.DB.batch([
      pullRequest(A, 11, 1),
      revision({ repository: A, pr: 11, sha: "a1", seq: 1, issue: 1, at: 100, size: [30, 5, 3] }),
      revision({ repository: A, pr: 11, sha: "a2", seq: 2, issue: 1, at: 200, size: [40, 8, 4] }),
      review(A, 11, "a1", [2, 1]),
      review(A, 11, "a2", [1, 0]),
      runRow(A, 1, 1, "implement"),
      runRow(A, 1, 2, "fix"),
      check(A, 11, "a1", "failure"),
      check(A, 11, "a2", "success"),
      // 名前・App が違うチェックの失敗は数えない
      check(A, 11, "a2", "failure", { name: "pullfrog-approval", appSlug: "pullfrog" }),
      check(A, 11, "a2", "failure", { appSlug: "other-app" }),
    ]);

    expect(await query()).toEqual([
      {
        repository: A,
        issue: 1,
        revisions: 2,
        blocking_total: 3,
        nonblocking_total: 1,
        reviewed_revisions: 2,
        unparsed_reviews: 0,
        additions: 70,
        deletions: 13,
        changed_files: 7,
        sized_revisions: 2,
        last_additions: 40,
        last_deletions: 8,
        last_changed_files: 4,
        fix_runs: 1,
        ci_failures: 1,
        ci_failed_revisions: 1,
      },
    ]);
  });

  it("同じ版で check が 2 回落ちたら、失敗は 2・落ちた版は 1", async () => {
    await env.DB.batch([
      pullRequest(A, 21, 2),
      revision({ repository: A, pr: 21, sha: "b1", seq: 1, issue: 2, at: 100, size: [1, 1, 1] }),
      check(A, 21, "b1", "failure"),
      check(A, 21, "b1", "failure"),
    ]);

    const [row] = await query();
    expect(row).toMatchObject({ issue: 2, ci_failures: 2, ci_failed_revisions: 1 });
  });

  it("読めなかったレビューの版は、指摘の合計に入らず unparsed_reviews に数える", async () => {
    await env.DB.batch([
      pullRequest(A, 31, 3),
      revision({ repository: A, pr: 31, sha: "c1", seq: 1, issue: 3, at: 100, size: [1, 1, 1] }),
      revision({ repository: A, pr: 31, sha: "c2", seq: 2, issue: 3, at: 200, size: [1, 1, 1] }),
      review(A, 31, "c1", [4, 2]),
      review(A, 31, "c2", "unparsed"),
    ]);

    const [row] = await query();
    expect(row).toMatchObject({
      issue: 3,
      revisions: 2,
      blocking_total: 4,
      nonblocking_total: 2,
      reviewed_revisions: 1,
      unparsed_reviews: 1,
    });
  });

  it("大きさが NULL の版は合計に入らず、分かった版の数を sized_revisions に出す", async () => {
    await env.DB.batch([
      pullRequest(A, 41, 4),
      revision({ repository: A, pr: 41, sha: "d1", seq: 1, issue: 4, at: 100, size: [10, 2, 1] }),
      revision({ repository: A, pr: 41, sha: "d2", seq: 2, issue: 4, at: 200, size: [20, 3, 2] }),
      revision({ repository: A, pr: 41, sha: "d3", seq: 3, issue: 4, at: 300, size: null }),
    ]);

    const [row] = await query();
    expect(row).toMatchObject({
      issue: 4,
      revisions: 3,
      additions: 30,
      deletions: 5,
      changed_files: 3,
      sized_revisions: 2,
      // 最後の版（d3）の大きさは分からない
      last_additions: null,
      last_deletions: null,
      last_changed_files: null,
      // レビューが無ければ合計は NULL
      blocking_total: null,
      nonblocking_total: null,
      reviewed_revisions: 0,
      unparsed_reviews: 0,
    });
  });

  it("最後の版は first_seen_at が最も新しい版。同じ時刻なら pr・seq が大きいほう", async () => {
    await env.DB.batch([
      pullRequest(A, 51, 5),
      pullRequest(A, 52, 5),
      revision({ repository: A, pr: 51, sha: "e1", seq: 1, issue: 5, at: 100, size: [1, 1, 1] }),
      revision({ repository: A, pr: 51, sha: "e2", seq: 2, issue: 5, at: 300, size: [2, 2, 2] }),
      revision({ repository: A, pr: 52, sha: "e3", seq: 1, issue: 5, at: 300, size: [3, 3, 3] }),
    ]);

    const [row] = await query();
    expect(row).toMatchObject({
      issue: 5,
      last_additions: 3,
      last_deletions: 3,
      last_changed_files: 3,
    });
  });

  it("別のリポジトリの同じ Issue 番号は、別の行になる", async () => {
    await env.DB.batch([
      pullRequest(A, 61, 6),
      pullRequest(B, 62, 6),
      revision({ repository: A, pr: 61, sha: "f1", seq: 1, issue: 6, at: 100, size: [1, 0, 1] }),
      revision({ repository: B, pr: 62, sha: "g1", seq: 1, issue: 6, at: 100, size: [5, 0, 1] }),
      revision({ repository: B, pr: 62, sha: "g2", seq: 2, issue: 6, at: 200, size: [6, 0, 1] }),
      review(A, 61, "f1", [1, 0]),
      review(B, 62, "g1", [3, 1]),
      runRow(A, 6, 1, "fix"),
      runRow(B, 6, 2, "fix"),
      runRow(B, 6, 3, "fix"),
      check(B, 62, "g1", "failure"),
    ]);

    const rows = await query();
    expect(rows.map((r) => [r.repository, r.issue])).toEqual([
      [A, 6],
      [B, 6],
    ]);
    expect(rows[0]).toMatchObject({
      revisions: 1,
      blocking_total: 1,
      additions: 1,
      fix_runs: 1,
      ci_failures: 0,
    });
    expect(rows[1]).toMatchObject({
      revisions: 2,
      blocking_total: 3,
      additions: 11,
      fix_runs: 2,
      ci_failures: 1,
      ci_failed_revisions: 1,
    });
  });

  it("直しの回も CI の失敗も無い Issue は、0 で出る", async () => {
    await env.DB.batch([
      pullRequest(A, 71, 7),
      revision({ repository: A, pr: 71, sha: "h1", seq: 1, issue: 7, at: 100, size: [1, 1, 1] }),
      runRow(A, 7, 1, "implement"),
      check(A, 71, "h1", "success"),
    ]);

    const [row] = await query();
    expect(row).toMatchObject({ issue: 7, fix_runs: 0, ci_failures: 0, ci_failed_revisions: 0 });
  });
});
