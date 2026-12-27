/**
 * PR と Issue の結び（pull_issues）から、始める前の見立てと実際を並べる問い合わせ。
 */
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

import estimateVsActual from "../../queries/estimate-vs-actual.sql?raw";
import pullLedger from "../../queries/pull-ledger.sql?raw";
import pullOutcomes from "../../queries/pull-outcomes.sql?raw";
import { clearRecords } from "./support/factory.ts";
import { FAKE_REPOSITORY as REPO } from "./support/fake-github.ts";
import { labels, merged, outcome, revision, run, spent } from "./support/pull-rows.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const old = Date.now() - 30 * DAY;

beforeEach(clearRecords);

const linked = (pr: number, issue: number) =>
  env.DB.prepare("INSERT INTO pull_issues (repository, pr, issue) VALUES (?, ?, ?)").bind(
    REPO,
    pr,
    issue,
  );

describe("見立てと実際の問い合わせ", () => {
  it("pull-ledger.sql・pull-outcomes.sql: 本文で結んだ PR にも見立てを出し、いくつもあれば重いほうを出す。行も費用も増えない", async () => {
    await env.DB.batch([
      merged(1, null, old),
      linked(1, 11),
      linked(1, 12),
      ...labels("x", 11, "minor", old - 2),
      ...labels("y", 12, "severe", old - 1),
      // ブランチの名前から引けた PR は、本文の結びを見ない
      merged(2, 11, old - 1),
      linked(2, 12),
      run(11, 1, "implement"),
      env.DB.prepare(
        "INSERT INTO sessions (repository, session_id, issue, run) VALUES (?, 'r1', 11, 1)",
      ).bind(REPO),
      spent("r1", 4),
    ]);
    const { results } = await env.DB.prepare(pullLedger).all();
    expect(results).toMatchObject([
      { pr: 1, risk: "severe", effort: "low", cost_usd: null },
      { pr: 2, risk: "minor", cost_usd: 4 },
    ]);
    expect(results).toHaveLength(2);
    const outcomes = await env.DB.prepare(pullOutcomes).all();
    expect(outcomes.results).toMatchObject([
      { risk: "minor", effort: "low", merged: 1 },
      { risk: "severe", effort: "low", merged: 1 },
    ]);
  });

  it("estimate-vs-actual.sql: 始める前の見立てごとに、仕事を 1 件ずつ数えて実際を並べる", async () => {
    const fact = (pr: number, at: number, hours: number, returned: number) =>
      env.DB.prepare(
        `INSERT INTO pull_facts (repository, pr, merged_at, by_person, first_commit_at, review_failed,
           sonar_failed, returned) VALUES (?, ?, ?, 0, ?, 0, 0, ?)`,
      ).bind(REPO, pr, at, at - hours * HOUR, returned);
    const session = (pr: number, cost: number) => [
      spent(`s${pr}`, cost),
      env.DB.prepare(
        "INSERT INTO session_pulls (repository, session_id, pr, title, at) VALUES (?, ?, ?, '題', 1)",
      ).bind(REPO, `s${pr}`, pr),
    ];
    await env.DB.batch([
      env.DB.prepare("DELETE FROM pull_facts"),
      // Issue 11: PR 2 つで 1 件。始めた後に見立てが重くなった（12・13 は、始めた後に初めて付いた）
      ...labels("a1", 11, "minor", old - 9 * HOUR),
      ...labels("a2", 11, "severe", old - HOUR),
      merged(1, null, old - 6 * HOUR),
      merged(2, null, old),
      linked(1, 11),
      linked(2, 11),
      fact(1, old - 6 * HOUR, 2, 1),
      fact(2, old, 1, 2),
      ...session(1, 3),
      ...session(2, 5),
      outcome(2, "caused-fix", 90, old + DAY),
      // Issue 12・13: 1 つの PR を 2 件で分ける
      ...labels("b", 12, "minor", old - 9),
      ...labels("c", 13, "critical", old - 9),
      merged(3, null, old),
      linked(3, 12),
      linked(3, 13),
      fact(3, old, 4, 2),
      ...session(3, 10),
      // どの Issue にも結べない PR
      merged(4, null, old),
    ]);
    const { results } = await env.DB.prepare(estimateVsActual).all();
    const row = { repository: REPO, driver: "other", partial: 0 };
    expect(results).toEqual([
      {
        ...row,
        first_risk: null,
        first_effort: null,
        works: 1,
        pulls: 1,
        reestimated: 0,
        late: 0,
        costed: 0,
        cost_median: null,
        cost_mean: null,
        hours_median: null,
        hours_mean: null,
        returned_median: null,
        returned_mean: null,
        troubled: 0,
      },
      {
        ...row,
        first_risk: "critical",
        first_effort: "low",
        works: 1,
        pulls: 1,
        reestimated: 0,
        late: 1,
        costed: 1,
        cost_median: 5,
        cost_mean: 5,
        hours_median: 4,
        hours_mean: 4,
        returned_median: 1,
        returned_mean: 1,
        troubled: 0,
      },
      {
        ...row,
        first_risk: "minor",
        first_effort: "low",
        works: 2,
        pulls: 3,
        reestimated: 1,
        late: 1,
        costed: 2,
        // 3 + 5 と、10 の半分
        cost_median: 6.5,
        cost_mean: 6.5,
        // 8 時間（最初の着手から最後のマージまで）と 4 時間
        hours_median: 6,
        hours_mean: 6,
        returned_median: 2,
        returned_mean: 2,
        troubled: 1,
      },
    ]);
  });
});

describe("仕事ごとのビュー（work_results）", () => {
  it("自動の回のある仕事は、Issue のすべての回と、PR に結べたセッションの費用を足し、記録の無い回を数える", async () => {
    const session = (id: string, n: number) =>
      env.DB.prepare(
        "INSERT INTO sessions (repository, session_id, issue, run) VALUES (?, ?, 21, ?)",
      ).bind(REPO, id, n);
    await env.DB.batch([
      merged(5, 21, old),
      run(21, 1, "refine"),
      run(21, 2, "implement"),
      run(21, 3, "fix"),
      revision(5, 21, 1, 2),
      session("r1", 1),
      session("r2", 2),
      spent("r1", 1),
      spent("r2", 4),
      spent("talk", 2),
      env.DB.prepare(
        "INSERT INTO session_pulls (repository, session_id, pr, title, at) VALUES (?, 'talk', 5, '題', 1)",
      ).bind(REPO),
    ]);
    const { results } = await env.DB.prepare("SELECT * FROM work_results").all();
    expect(results).toMatchObject([
      { issue: 21, first_pr: 5, driver: "auto", cost_usd: 7, missing_runs: 1 },
    ]);
    expect(results).toHaveLength(1);
  });

  it("自動の回が作った仕事の着手は、回が受け取った時刻。最初の PR のマージの後に付いた見立ても拾う", async () => {
    const fact = (pr: number, at: number) =>
      env.DB.prepare(
        `INSERT INTO pull_facts (repository, pr, merged_at, by_person, first_commit_at, review_failed,
           sonar_failed, returned) VALUES (?, ?, ?, 0, ?, 0, 0, 0)`,
      ).bind(REPO, pr, at, at - HOUR);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM pull_facts"),
      merged(6, 22, old),
      run(22, 1, "implement", old - 4 * HOUR),
      revision(6, 22, 1, 1),
      fact(6, old),
      // 人が作った PR を、自動の回が直しただけ
      merged(7, 23, old),
      run(23, 1, "fix", old - 4 * HOUR),
      revision(7, 23, 1, 1),
      fact(7, old),
      merged(8, null, old - 2 * HOUR),
      merged(9, null, old),
      linked(8, 24),
      linked(9, 24),
      ...labels("z", 24, "severe", old - HOUR / 2),
      fact(8, old - 2 * HOUR),
      fact(9, old),
    ]);
    const { results } = await env.DB.prepare("SELECT * FROM work_results ORDER BY issue").all();
    expect(results).toMatchObject([
      { issue: 22, driver: "auto", started_at: old - 4 * HOUR },
      { issue: 23, driver: "auto", started_at: old - HOUR },
      { issue: 24, first_risk: "severe", estimated_at: old - HOUR / 2, started_at: old - 3 * HOUR },
    ]);
  });
});
