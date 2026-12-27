/**
 * ダッシュボードの数え方（src/console/core/kpi.ts・deploys.ts、src/reconcile/core/pull-facts.ts）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { dayStartAt, deployDays } from "../../src/console/core/deploys.ts";
import { type KpiPull, kpiOf } from "../../src/console/core/kpi.ts";
import {
  byPerson,
  commitsOf,
  failedOnce,
  mergedPulls,
} from "../../src/reconcile/core/pull-facts.ts";

const pull = (over: Partial<KpiPull> = {}): KpiPull => ({
  repository: "a/b",
  at: 5,
  auto: true,
  unattended: false,
  lead: 10,
  review_failed: 0,
  sonar_failed: 0,
  returned: 0,
  troubled: false,
  ...over,
});

describe("期間のまとめ", () => {
  it("期間の中だけを数え、終わりの時刻は入れない", () => {
    const all = [pull({ at: 1 }), pull({ at: 2 }), pull({ at: 3 })];
    assert.equal(kpiOf(all, 2, 3).merged, 1);
  });

  it("AI だけで作り、人が承認した PR は、自動マージにも AI だけにも数えない", () => {
    const all = [
      pull({ unattended: true }),
      pull({ unattended: true, auto: false }),
      pull(),
      pull({ auto: false }),
    ];
    const { auto, alone, auto_rate } = kpiOf(all, 0, 9);
    assert.deepEqual([auto, alone, auto_rate], [2, 1, 0.5]);
  });

  it("着手が分からない PR は、時間の平均と中央値にだけ入れない", () => {
    const all = [10, 20, 90, null].map((lead) => pull({ lead }));
    const { merged, lead_mean, lead_median } = kpiOf(all, 0, 9);
    assert.deepEqual([merged, lead_mean, lead_median], [4, 40, 20]);
    assert.equal(kpiOf([pull({ lead: 1 }), pull({ lead: 4 })], 0, 9).lead_median, 2.5);
  });

  it("突き返しは、commit の数を PR の数で割る", () => {
    const all = [pull({ review_failed: 2, sonar_failed: 1, returned: 2 }), pull()];
    const { returned_mean, review_failed, sonar_failed } = kpiOf(all, 0, 9);
    assert.deepEqual([returned_mean, review_failed, sonar_failed], [1, 2, 1]);
  });

  it("1 件も無ければ、割合も平均も 0 と言わない", () => {
    const { auto_rate, lead_mean, lead_median, returned_mean } = kpiOf([], 0, 9);
    assert.deepEqual([auto_rate, lead_mean, lead_median, returned_mean], [null, null, null, null]);
  });
});

describe("配布の日", () => {
  const at = (iso: string): number => Date.parse(iso);

  it("日本時間の 0 時で区切る", () => {
    assert.equal(dayStartAt(at("2026-12-01T14:59:59Z")), at("2026-11-30T15:00:00Z"));
    assert.equal(dayStartAt(at("2026-12-01T15:00:00Z")), at("2026-12-01T15:00:00Z"));
  });

  it("同じ日の配布は、最初と最後の時刻でまとめる", () => {
    const times = ["2026-12-01T01:00:00Z", "2026-12-01T03:00:00Z", "2026-12-01T16:00:00Z"].map(at);
    const days = deployDays(times.map((time) => ({ at: time, sha: null })));
    assert.deepEqual(
      days.map(({ from, to, deploys }) => [from, to, deploys.length]),
      [
        [times[0], times[1], 2],
        [times[2], times[2], 1],
      ],
    );
  });
});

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
