/**
 * マージした PR の事実の読み方（src/reconcile/core/pull-facts.ts）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  byPerson,
  commitsOf,
  failedOnce,
  mergedPulls,
} from "../../src/reconcile/core/pull-facts.ts";

describe("GitHub から読むもの", () => {
  const listed = (number: number, merged: string | null, updated: string, ref = "claude/x") => ({
    number,
    merged_at: merged,
    updated_at: updated,
    head: { ref },
  });
  const SINCE = Date.parse("2026-12-10T00:00:00Z");

  it("期間の中でマージした PR だけを選び、版の PR は除く", () => {
    const { pulls, done } = mergedPulls(
      [
        listed(1, "2026-12-11T00:00:00Z", "2026-12-12T00:00:00Z"),
        listed(2, null, "2026-12-12T00:00:00Z"),
        listed(3, "2026-12-11T00:00:00Z", "2026-12-12T00:00:00Z", "release-please--main"),
        listed(4, "2026-12-09T00:00:00Z", "2026-12-12T00:00:00Z"),
      ],
      SINCE,
    );
    assert.deepEqual([pulls.map(({ pr }) => pr), done], [[1], false]);
  });

  it("期間より前の更新が出てきたら、続きのページを読まない", () => {
    assert.equal(mergedPulls([listed(1, null, "2026-12-09T00:00:00Z")], SINCE).done, true);
  });

  const mergedBy = (type: string) => ({ merged_by: { login: "x", type } });
  const review = (state: string, type: string) => ({ state, user: { login: "y", type } });

  it("人のマージと承認だけを、人が通したと読む", () => {
    assert.equal(byPerson(mergedBy("Bot"), [review("APPROVED", "Bot")]), false);
    assert.equal(byPerson(mergedBy("Bot"), [review("COMMENTED", "User")]), false);
    assert.equal(byPerson(mergedBy("Bot"), [review("APPROVED", "User")]), true);
    assert.equal(byPerson(mergedBy("User"), []), true);
    assert.equal(byPerson({ merged_by: null }, []), true);
  });

  it("着手は、並びによらず、いちばん古い commit の時刻", () => {
    const commit = (sha: string, date: string) => ({ sha, commit: { author: { date } } });
    assert.deepEqual(
      commitsOf([commit("a", "2026-12-02T00:00:00Z"), commit("b", "2026-12-01T00:00:00Z")]),
      { shas: ["a", "b"], firstAt: Date.parse("2026-12-01T00:00:00Z") },
    );
    assert.equal(commitsOf([]).firstAt, null);
  });

  it("流し直して通った不合格も数え、別の App や別の名前のチェックは数えない", () => {
    const check = { name: "pullfrog-approval", appSlug: "pullfrog" };
    const run = (slug: string, name: string, conclusion: string) => ({
      app: { slug },
      name,
      conclusion,
    });
    const passed = run("pullfrog", check.name, "success");
    const failed = (...runs: unknown[]) => failedOnce({ check_runs: [passed, ...runs] }, check);
    assert.equal(failed(), false);
    assert.equal(failed(run("pullfrog", check.name, "failure")), true);
    assert.equal(failed(run("other-app", check.name, "failure")), false);
    assert.equal(failed(run("pullfrog", "pullfrog", "failure")), false);
  });
});
