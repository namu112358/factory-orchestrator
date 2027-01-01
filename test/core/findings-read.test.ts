/** 返信の無い指摘を読む PR と、読むとき。値はすべて作り物 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { madeByAi } from "../../src/director/core/requeue.ts";
import { needsFindingsRead } from "../../src/github/core/findings-read.ts";
import type { PullRow } from "../../src/github/core/observe.ts";
import { DEFAULT_NAMING } from "../../src/repository/core/naming.ts";

const run = (
  job: "implement" | "reassess" | "refine" | "fix",
  madePr: number | null,
  requestedAt = 10,
) => ({
  run: requestedAt,
  job,
  pr: null,
  sha: null,
  requestedAt,
  end: (madePr === null ? null : "pr-created") as "pr-created" | "failed" | null,
  madePr,
});

describe("AI の回が作った PR か（台帳で見る）", () => {
  const of = (runs: ReturnType<typeof run>[], closedAt: number | null = null) =>
    madeByAi({ runs, closedAt }, 20);

  it("最後に PR を作った回に結ばれた PR だけ。直しの回が動いていても読む", () => {
    assert.equal(of([run("implement", 20), run("fix", null, 11)]), true);
    assert.equal(of([run("implement", 20), run("implement", 21, 11)]), false);
    assert.equal(of([run("implement", 19), run("reassess", 20, 11)]), true);
  });

  it("PR を作った回が無い・閉じる前の回しか無いなら、AI の PR と見ない", () => {
    assert.equal(of([{ ...run("implement", null), end: "failed" }]), false);
    assert.equal(of([]), false);
    assert.equal(of([run("refine", null)]), false);
    assert.equal(of([run("implement", 20)], 15), false);
  });
});

describe("指摘を読むとき", () => {
  const row: PullRow = { number: 20, state: "open", draft: true, headSha: "a", closedAt: null };
  const check = (name: string, conclusion: string | null, slug = "github-actions") => ({
    name,
    status: conclusion === null ? "in_progress" : "completed",
    conclusion,
    app: { slug },
  });
  const review = (conclusion: string | null) => check("pullfrog-approval", conclusion, "pullfrog");
  const needs = (runs: unknown[], over: Partial<PullRow> = {}) =>
    needsFindingsRead(
      { issue: null, pulls: [], checks: { check_runs: runs } },
      { ...row, ...over },
      DEFAULT_NAMING,
      () => true,
    );
  const ci = [check("check", "success"), check("pr-title", "success")];

  it("検査とレビューの合否が終わっていれば、落ちていても読む", () => {
    assert.equal(needs([...ci, review("success")]), true);
    assert.equal(needs([check("check", "failure"), ci[1], review("failure")]), true);
  });

  it("1 つでも付いていない・終わっていなければ読まない", () => {
    assert.equal(needs(ci), false);
    assert.equal(needs([...ci, review(null)]), false);
    assert.equal(needs([ci[0], review("success")]), false);
    assert.equal(needs([...ci, review("success"), check("lint", null)]), false);
  });

  it("AI の回が作った PR でない・付くはずの門のチェックが欠けているなら読まない", () => {
    const reads = { issue: null, pulls: [], checks: { check_runs: [...ci, review("success")] } };
    const knownGates = ["issue-link"];
    assert.equal(
      needsFindingsRead(reads, row, DEFAULT_NAMING, () => false),
      false,
    );
    assert.equal(
      needsFindingsRead({ ...reads, knownGates }, row, DEFAULT_NAMING, () => true),
      false,
    );
  });

  it("閉じた PR では読まない", () => {
    assert.equal(needs([...ci, review("success")], { state: "closed" }), false);
  });
});
