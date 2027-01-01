import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { autoPickDay, nextAutoPickDayAt } from "../../src/director/core/auto-pick.ts";
import { initialState, selectToStart } from "../../src/director/core/gate.ts";
import { autoSkipOf } from "../../src/director/core/next-work.ts";
import { planSettings } from "../../src/director/core/plan-ledger.ts";
import { type Ledger, plan, planAll, type PlanOptions } from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import type { Observed } from "../../src/github/core/observe.ts";
import { HOUR, ISSUE, T0, fires, ledger, observed, pull, run } from "./support/plan-fixtures.ts";

const NOW = T0 + HOUR;

describe("自動のリファインメント（next:refine の札なしに拾う）", () => {
  it("オーケストレーターがまだ回を起こしていなければ、リファインメントの待ちにして起動する", () => {
    const p = plan(ledger(), observed({ labels: ["priority:p1"] }), NOW, {
      room: true,
      autoRefine: true,
    });
    assert.equal(p.phase, "refine-wait");
    assert.equal(p.job, "refine");
    assert.deepEqual(
      fires(p).map((a) => a.job),
      ["refine"],
    );
  });

  it("切り替え（PLAN_AUTO_REFINE）が切なら拾わない（既定は切）", () => {
    const p = plan(ledger(), observed({ labels: ["priority:p1"] }), NOW, { room: true });
    assert.equal(p.job, null);
    assert.equal(fires(p).length, 0);
    assert.equal(planSettings({}).autoRefine, false);
    assert.equal(planSettings({ PLAN_AUTO_REFINE: "true" }).autoRefine, true);
  });

  it("見立ての無い Issue・範囲の外の Issue も、優先度の列で拾う。人が進める Issue は拾わない", () => {
    const decide = (labels: string[]) =>
      plan(ledger(), observed({ labels }), NOW, { room: true, autoRefine: true });
    for (const labels of [[], ["priority:p1", "risk:critical"]]) {
      const p = decide(labels);
      assert.equal(fires(p).length, 1, labels.join(","));
      assert.deepEqual([p.lane, p.auto], ["priority", true]);
    }
    assert.equal(decide(["risk:minor", "effort:low"]).lane, "scope");
    assert.equal(fires(decide(["priority:p1", LABELS.human])).length, 0);
  });

  it("分割で作った子の最初の整えは、合図があっても自動で拾ったものに数える。後の整えと、ふつうの Issue は数えない", () => {
    const auto = (o: Partial<Observed>, l: Ledger = ledger()) =>
      plan(l, observed({ labels: [LABELS.refine], ...o }), NOW, { room: true }).auto;
    const again = ledger([run({ run: 1, job: "refine", end: "refined", endedAt: T0 + HOUR / 3 })]);
    assert.equal(auto({ splitChild: true }), true);
    assert.equal(auto({ splitChild: true }, again), false);
    assert.equal(auto({ splitChild: true, labels: [LABELS.implement] }), false);
    assert.equal(auto({}), false);
  });

  it("オーケストレーターのリファインメントの後で人が合図を外した Issue は、拾い直さない", () => {
    const refined = run({ run: 1, job: "refine", end: "refined", endedAt: T0 + 20 * 60_000 });
    const p = plan(ledger([refined]), observed({ labels: ["priority:p0"] }), NOW, {
      room: true,
      autoRefine: true,
    });
    assert.equal(fires(p).length, 0);
  });

  it("PR がある Issue（マージされて開いたまま・人の PR）は拾わない", () => {
    for (const state of ["merged", "open", "closed"] as const) {
      const p = plan(
        ledger([], [], { closedAt: T0 }),
        observed({ labels: ["priority:p1"], pull: pull({ state }) }),
        NOW,
        { room: true, autoRefine: true },
      );
      assert.equal(fires(p).length, 0, state);
    }
  });

  it("枠が 1 つなら、人が頼んだもの（優先度なし）を、自動で拾ったものより先に起動する。人だけが付ける priority:p0 は、自動で拾ったものでも先", () => {
    const asked = 8;
    const started = (priority: string) =>
      planAll(
        [
          { ledger: ledger(), observed: observed({ labels: [priority, "risk:minor"] }) },
          {
            ledger: { ...ledger(), issue: asked },
            observed: observed({ issue: asked, labels: [LABELS.refine] }),
          },
        ],
        NOW,
        undefined,
        { perOwner: 1, total: null },
        { autoRefine: true },
      )
        .filter((p) => fires(p).length > 0)
        .map((p) => [p.issue, p.job]);
    assert.deepEqual(started("priority:p1"), [[asked, "refine"]]);
    assert.deepEqual(started("priority:p0"), [[ISSUE, "refine"]]);
  });
});

describe("関門の並びの順（rank）", () => {
  const waiting = (issue: number, since: number, rank?: number) => ({
    ...initialState(issue),
    turn: "waiting" as const,
    waitingSince: since,
    ...(rank === undefined ? {} : { rank }),
  });

  it("並びの順の小さいものを、待ち始めた順より先に選ぶ。直しの待ちはさらに先", () => {
    const states = [
      waiting(1, T0, 30),
      waiting(2, T0 + HOUR, 5),
      { ...waiting(3, T0 + 2 * HOUR, 40), work: "fix" as const },
    ];
    assert.deepEqual(selectToStart(states, undefined, { perOwner: 2, total: null }), [3, 2]);
  });
});

describe("自動で拾う Issue を書いた人（Issue #783）", () => {
  const opts = { room: true, autoRefine: true };
  // オーケストレーターは planOne で、plan の結果に拾わなかった理由（autoSkipOf）を足して書く
  const decide = (l: Ledger, o: Observed, now: number, options: PlanOptions = opts) => {
    const p = plan(l, o, now, options);
    return { ...p, autoSkip: autoSkipOf(p, o, l, options) };
  };

  it("書いた人を信頼できなければ拾わず、理由（外の人・確かめられなかった）を出す", () => {
    for (const trust of ["outside", "unverified"] as const) {
      const p = decide(
        ledger(),
        observed({ labels: ["priority:p1"], authorTrust: trust }),
        NOW,
        opts,
      );
      assert.equal(p.phase, "human-driven", trust);
      assert.equal(fires(p).length, 0, trust);
      assert.equal(p.autoSkip, trust);
      assert.equal(
        p.actions.some((a) => a.type === "labels"),
        false,
        "ラベルは書かない",
      );
    }
    const trusted = decide(
      ledger(),
      observed({ labels: ["priority:p1"], authorTrust: "trusted" }),
      NOW,
      opts,
    );
    assert.equal(trusted.job, "refine");
    assert.equal(trusted.autoSkip, null);
  });

  it("書いた人の信頼が無い姿（observe を通らない）は、確かめられなかったとして拾わない", () => {
    const { authorTrust: _, ...unknown } = observed({ labels: ["priority:p1"] });
    const p = decide(ledger(), unknown, NOW, opts);
    assert.equal(p.job, null);
    assert.equal(p.autoSkip, "unverified");
  });

  it("人の合図（next:refine）・拾う候補でない Issue・切り替えが切なら、書いた人を見ない（理由も出さない）", () => {
    const outside = (labels: string[], options = opts) =>
      decide(ledger(), observed({ labels, authorTrust: "outside" }), NOW, options);
    assert.equal(outside(["priority:p1", LABELS.refine]).job, "refine");
    assert.equal(outside(["priority:p1", LABELS.refine]).autoSkip, null);
    assert.equal(outside(["type:epic"]).autoSkip, null);
    assert.equal(outside(["priority:p1"], { room: true, autoRefine: false }).autoSkip, null);
  });

  it("書いた人を信頼できなくても、閉じている・PR がある・回がもうある Issue には、理由を出さない", () => {
    const idle = { phase: "human-driven", job: null, wait: null } as const;
    const skip = (o: Partial<Observed>, l = ledger()) =>
      autoSkipOf(
        idle,
        observed({ labels: ["priority:p1"], authorTrust: "outside", ...o }),
        l,
        opts,
      );
    assert.equal(skip({}), "outside");
    assert.equal(skip({ open: false }), null, "閉じている");
    assert.equal(skip({ pull: pull() }), null, "PR がある");
    const refined = run({ run: 1, job: "refine", end: "refined", endedAt: T0 });
    assert.equal(skip({}, ledger([refined])), null, "回がもうある");
  });
});

describe("自動で拾う 1 日の件数", () => {
  it("1 日は日本時間の 0 時で替わる", () => {
    const midnight = Date.parse("2026-12-27T00:00:00+09:00");
    assert.equal(autoPickDay(midnight), autoPickDay(midnight - 1) + 1);
    assert.equal(nextAutoPickDayAt(midnight - 1), midnight);
    assert.equal(nextAutoPickDayAt(midnight), midnight + 24 * HOUR);
  });

  it("広い段階では AUTO_START_PER_DAY だけを上限に使い、標準では使わない", () => {
    const vars = { PLAN_AUTO_PICK_PER_DAY: "9", AUTO_START_PER_DAY: "2" };
    assert.equal(planSettings(vars, "wide").autoPickPerDay, 2);
    assert.equal(planSettings(vars).autoPickPerDay, 9);
    assert.equal(planSettings({}, "wide").autoRefine, true);
  });

  it("上限は、置かなければ・読めなければ無し", () => {
    assert.equal(planSettings({}).autoPickPerDay, null);
    assert.equal(planSettings({ PLAN_AUTO_PICK_PER_DAY: "x" }).autoPickPerDay, null);
    assert.equal(planSettings({ PLAN_AUTO_PICK_PER_DAY: "5" }).autoPickPerDay, 5);
  });
});
