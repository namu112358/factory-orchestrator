/**
 * plan をオーケストレーターで動かして見つかった場面。src/director/core/plan.ts の決まりを 1 つずつ足して通す
 * （場面ごとの枝は足さない）。台帳は applyPlan（src/director/core/plan-ledger.ts）で書き換え、plan を順に呼ぶ。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { applyPlan, emptyLedger, waiting } from "../../src/director/core/plan-ledger.ts";
import {
  plan,
  type Ledger,
  type Plan,
  type RunRow,
  type WaitRow,
} from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { HANDOVER_GRACE_MS, MAX_BLOCKED } from "../../src/flow/core/rules.ts";
import type { Observed, ObservedPull } from "../../src/github/core/observe.ts";

const T0 = Date.UTC(2026, 11, 16, 0, 0, 0);
const MIN = 60_000;
const ISSUE = 7;
const GO = [LABELS.implement];

const observed = (o: Partial<Observed> = {}): Observed => ({
  issue: ISSUE,
  open: true,
  closedAt: null,
  labels: GO,
  assignees: [],
  status: null,
  fields: {},
  pull: null,
  ...o,
});

const pull = (o: Partial<ObservedPull> = {}): ObservedPull => ({
  number: 20,
  state: "open",
  draft: true,
  headSha: "a1",
  closedAt: null,
  ci: { state: "failure", completedAt: T0 },
  review: { state: "success", completedAt: T0 },
  changesRequestedAt: null,
  conflict: false,
  reopenedAt: null,
  conflictPending: false,
  queueFailed: false,
  queueLeft: false,
  behind: false,
  ...o,
});

const blockedRun: RunRow = {
  run: 1,
  job: "implement",
  owner: null,
  pr: null,
  sha: null,
  requestedAt: T0,
  firedAt: T0,
  claimedAt: T0 + MIN,
  aliveAt: null,
  end: "blocked",
  endedAt: T0 + 10 * MIN,
  madePr: null,
};

const withRuns = (...runs: RunRow[]): Ledger => ({ ...emptyLedger(ISSUE), runs });
const step = (l: Ledger, p: Plan, now: number) => applyPlan(l, p.actions, now);
const types = (p: Plan) => p.actions.map((a) => a.type);

describe("Routine が自分で state:needs-answer を付けて、/done blocked で止まった", () => {
  it("ラベルが今の姿にある: 答え待ちの人待ち（書き終えたもの）。人が外したら解いて、付け直さない", () => {
    const l = withRuns(blockedRun);
    const o = observed({ labels: [...GO, LABELS.answer] });
    const p = plan(l, o, T0 + 11 * MIN);
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "answer", "人が止めたと読まない");
    const wait = p.actions.find((a) => a.type === "wait");
    assert.deepEqual(wait, {
      type: "wait",
      issue: ISSUE,
      reason: "answer",
      labelWritten: true,
      run: 1,
      sha: null,
    });
    assert.ok(!types(p).includes("labels"), "付いているので書かない");

    const l2 = step(l, p, T0 + 11 * MIN);
    const answered = plan(l2, observed(), T0 + 20 * MIN);
    assert.equal(answered.phase, "implement-wait", "1 回外せば進む");
    assert.ok(!answered.actions.some((a) => a.type === "wait"));
    assert.ok(answered.actions.some((a) => a.type === "fire"));
  });

  it("ラベルがまだ無い（/done が先）: オーケストレーターが書く。後で Routine が付けても、書き終えたものとして 1 回外せば進む", () => {
    const l = withRuns(blockedRun);
    const p = plan(l, observed(), T0 + 11 * MIN);
    assert.equal(p.wait, "answer");
    const labels = p.actions.find((a) => a.type === "labels");
    assert.deepEqual(labels?.type === "labels" ? labels.add : null, [LABELS.answer]);
    // 写しを書き終えた（オーケストレーターの endLabel が台帳に書く）
    const l2 = step(l, p, T0 + 11 * MIN);
    const written: Ledger = {
      ...l2,
      waits: l2.waits.map((w) => ({ ...w, labelWrittenAt: T0 + 12 * MIN })),
    };
    const p2 = plan(written, observed({ labels: [...GO, LABELS.answer] }), T0 + 13 * MIN);
    assert.equal(p2.wait, "answer");
    const answered = plan(written, observed(), T0 + 20 * MIN);
    assert.equal(answered.phase, "implement-wait");
  });

  it("同じ回の答え待ちを人が解いた後に、人がもう一度 state:needs-answer を付けた: 人が止めた", () => {
    const released: WaitRow = {
      reason: "answer",
      since: T0 + 11 * MIN,
      labelWrittenAt: T0 + 11 * MIN,
      releasedAt: T0 + 20 * MIN,
      labelClearedAt: T0 + 20 * MIN,
      run: 1,
      sha: null,
      toldAt: null,
    };
    const l: Ledger = { ...withRuns(blockedRun), waits: [released] };
    const p = plan(l, observed({ labels: [...GO, LABELS.answer] }), T0 + 30 * MIN);
    assert.equal(p.wait, "human");
  });
});

describe("解いた人待ちのラベルを、外し終える前に人が外した", () => {
  it("今の姿に無ければ外し終えたとして記録し、後で人が付けた state:needs-help を人が止めたと読む", () => {
    const released: WaitRow = {
      reason: "check-halted",
      since: T0,
      labelWrittenAt: T0,
      releasedAt: T0 + MIN,
      labelClearedAt: null,
      run: null,
      sha: "a1",
      toldAt: null,
    };
    const l: Ledger = { ...emptyLedger(ISSUE), waits: [released] };
    const p = plan(l, observed({ labels: [] }), T0 + 2 * MIN);
    assert.ok(
      p.actions.some((a) => a.type === "label-cleared" && a.since === T0),
      "外し終えたことを台帳に書く",
    );
    const l2 = step(l, p, T0 + 2 * MIN);
    assert.equal(l2.waits[0].labelClearedAt, T0 + 2 * MIN);
    const held = plan(l2, observed({ labels: [LABELS.help] }), T0 + HOUR_LATER);
    assert.equal(held.phase, "human-wait");
    assert.equal(held.wait, "human");
    assert.ok(
      !held.actions.some((a) => a.type === "labels"),
      "人が付けた state:needs-help を外さない",
    );
    assert.equal(waiting(step(l2, held, T0 + HOUR_LATER)), true);
  });

  it("まだ付いていれば、消し残しとして読む（人が止めたと読まない）", () => {
    const released: WaitRow = {
      reason: "check-halted",
      since: T0,
      labelWrittenAt: T0,
      releasedAt: T0 + MIN,
      labelClearedAt: null,
      run: null,
      sha: "a1",
      toldAt: null,
    };
    const l: Ledger = { ...emptyLedger(ISSUE), waits: [released] };
    const p = plan(l, observed({ labels: [LABELS.help] }), T0 + 2 * MIN);
    assert.notEqual(p.wait, "human");
    assert.ok(!p.actions.some((a) => a.type === "label-cleared"));
  });
});

const HOUR_LATER = 60 * MIN;

describe("PR を開いた実装の回が、まだ /done を知らせていない", () => {
  const working: RunRow = {
    ...blockedRun,
    end: null,
    endedAt: null,
    aliveAt: T0 + 5 * MIN,
  };
  const seen: Ledger = {
    ...withRuns(working),
    heads: [{ pr: 20, sha: "a1", firstSeenAt: T0 + 5 * MIN }],
  };

  it("PR を見てから HANDOVER_GRACE_MS は、CI が落ちても直しを起動せず、通っても Ready にしない（回に任せる）", () => {
    const failing = plan(seen, observed({ pull: pull() }), T0 + 6 * MIN);
    assert.equal(failing.phase, "review-wait");
    assert.ok(!types(failing).includes("fire"));
    assert.equal(failing.nextAt, T0 + 5 * MIN + HANDOVER_GRACE_MS);
    const passing = plan(
      seen,
      observed({ pull: pull({ ci: { state: "success", completedAt: T0 } }) }),
      T0 + 6 * MIN,
    );
    assert.ok(!types(passing).includes("ready"));
  });

  it("猶予が過ぎたら、オーケストレーターが回を引き取り（pr-created で終える）、PR の事実で決める（直しを起動する）", () => {
    const p = plan(seen, observed({ pull: pull() }), T0 + 5 * MIN + HANDOVER_GRACE_MS);
    assert.equal(p.phase, "fix-wait");
    assert.ok(p.actions.some((a) => a.type === "end-run" && a.end === "pr-created"));
    assert.ok(p.actions.some((a) => a.type === "fire" && a.job === "fix"));
  });
});

describe("前の人待ちのラベルを外す途中に、同じ種類の人待ちに入った（親の 3 回めのレビュー）", () => {
  it("外す途中のラベルを書き終えに数えない。外す写しが流れても人待ちのまま、ラベルを書き直す（直しの上限を越えない）", () => {
    const fix = (run: number, sha: string): RunRow => ({
      ...blockedRun,
      run,
      job: "fix",
      pr: 20,
      sha,
      requestedAt: T0 + run * MIN,
      claimedAt: T0 + run * MIN,
      end: "fixed",
      endedAt: T0 + run * MIN + 1,
    });
    const implemented: RunRow = { ...blockedRun, end: "pr-created", madePr: 20 };
    const limit: WaitRow = {
      reason: "fix-limit",
      since: T0 + 10 * MIN,
      labelWrittenAt: T0 + 10 * MIN,
      releasedAt: null,
      labelClearedAt: null,
      run: null,
      sha: "a3",
      toldAt: null,
    };
    let l: Ledger = {
      // 見直し（reassess）も済んでいる
      ...withRuns(implemented, fix(2, "a0"), fix(3, "a1"), fix(4, "a2"), {
        ...fix(5, "a3"),
        job: "reassess",
      }),
      waits: [limit],
      heads: [{ pr: 20, sha: "a3", firstSeenAt: T0 }],
    };
    const help = [...GO, LABELS.help];
    // step1: 頭が b1 に替わる（CI はまだ）。state:needs-help はまだある → 解いて、外す写しを出す
    const p1 = plan(
      l,
      observed({
        labels: help,
        pull: pull({ headSha: "b1", ci: { state: "pending", completedAt: null } }),
      }),
      T0 + 20 * MIN,
    );
    assert.equal(p1.phase, "review-wait");
    assert.ok(types(p1).includes("unwait"));
    l = step(l, p1, T0 + 20 * MIN);
    // step2: 外す写しがまだ流れていない。b1 の CI が落ちた → 直しの上限の人待ち。書き終えたものにしない
    const p2 = plan(l, observed({ labels: help, pull: pull({ headSha: "b1" }) }), T0 + 21 * MIN);
    assert.equal(p2.phase, "human-wait");
    assert.equal(p2.wait, "fix-limit");
    const wait = p2.actions.find((a) => a.type === "wait");
    assert.equal(wait?.type === "wait" ? wait.labelWritten : null, false);
    l = step(l, p2, T0 + 21 * MIN);
    // step3: 外す写しが流れて state:needs-help が無い → 人待ちのまま、state:needs-help を書き直す。直しを起動しない
    const p3 = plan(l, observed({ labels: GO, pull: pull({ headSha: "b1" }) }), T0 + 22 * MIN);
    assert.equal(p3.phase, "human-wait");
    assert.equal(p3.wait, "fix-limit");
    assert.ok(!types(p3).includes("fire"), "直しの上限を越えない");
    const labels = p3.actions.find((a) => a.type === "labels");
    assert.deepEqual(labels?.type === "labels" ? labels.add : null, [LABELS.help]);
  });
});

describe("PR を開いて /done の前の実装の回を、人が止めた", () => {
  it("state:needs-help を付けたら、その回も「止めた」で終えて降ろす", () => {
    const working: RunRow = { ...blockedRun, end: null, endedAt: null, aliveAt: T0 + 5 * MIN };
    const p = plan(
      withRuns(working),
      observed({ labels: [...GO, LABELS.help], pull: pull() }),
      T0 + 10 * MIN,
    );
    assert.equal(p.wait, "human");
    assert.ok(p.actions.some((a) => a.type === "end-run" && a.end === "stopped" && a.run === 1));
    assert.ok(p.actions.some((a) => a.type === "stop-run"));
  });
});

describe("人待ちの判定の境目", () => {
  const answerWait: WaitRow = {
    reason: "answer",
    since: T0 + 11 * MIN,
    labelWrittenAt: T0 + 11 * MIN,
    releasedAt: T0 + 20 * MIN,
    labelClearedAt: T0 + 20 * MIN,
    run: 1,
    sha: null,
    toldAt: null,
  };
  const NOW = T0 + 60 * MIN;
  const asked = observed({ labels: [...GO, LABELS.answer] });
  const waitOf = (p: Plan) => p.actions.find((a) => a.type === "wait");

  it("解いた答え待ちのラベルがまだ外れずに残っている: 人が止めたと読まず、合図のとおり進む", () => {
    const l: Ledger = {
      ...withRuns(blockedRun),
      waits: [{ ...answerWait, labelClearedAt: null }],
    };
    const p = plan(l, asked, NOW);
    assert.equal(p.phase, "implement-wait");
    assert.equal(p.wait, null);
    assert.ok(types(p).includes("fire"));
  });

  it("人待ちの間に、終えていない回が台帳に残っている: 「止めた」で終えて降ろし、次の見直しの時刻は無い", () => {
    const working: RunRow = {
      ...blockedRun,
      run: 2,
      requestedAt: NOW - 3 * MIN,
      firedAt: NOW - 3 * MIN,
      claimedAt: NOW - 2 * MIN,
      end: null,
      endedAt: null,
    };
    const l: Ledger = {
      ...withRuns(blockedRun, working),
      waits: [{ ...answerWait, releasedAt: null, labelClearedAt: null }],
    };
    const p = plan(l, asked, NOW);
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "answer");
    assert.equal(p.nextAt, null);
    assert.deepEqual(
      p.actions.filter((a) => a.type === "end-run" || a.type === "stop-run"),
      [
        { type: "end-run", issue: ISSUE, run: 2, end: "stopped", at: NOW },
        { type: "stop-run", issue: ISSUE, run: 2 },
      ],
    );
  });

  it("失敗で終わった回に、終わり方が求めるものと違う state:needs-answer が付いている: 人が止めた", () => {
    const p = plan(withRuns({ ...blockedRun, end: "failed" }), asked, NOW);
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "human");
  });

  const solvedOthers: { title: string; run: RunRow; solved: WaitRow }[] = [
    { title: "回", run: { ...blockedRun, run: 2 }, solved: answerWait },
    {
      title: "頭の commit",
      run: { ...blockedRun, sha: "b1" },
      solved: { ...answerWait, sha: "a1" },
    },
    { title: "理由", run: blockedRun, solved: { ...answerWait, reason: "missing" } },
  ];
  for (const { title, run, solved } of solvedOthers) {
    it(`前に解いた人待ちと、${title} だけが違う: 人が止めたと読まず、答え待ちとして記録する`, () => {
      const p = plan({ ...withRuns(run), waits: [solved] }, asked, NOW);
      assert.equal(p.wait, "answer");
      assert.deepEqual(waitOf(p), {
        type: "wait",
        issue: ISSUE,
        reason: "answer",
        labelWritten: true,
        run: run.run,
        sha: run.sha,
      });
    });
  }

  it("answer-loop で state:needs-answer だけが付いている: answer-loop の人待ちにし、ラベルは書き終えていない", () => {
    const loop = Array.from({ length: MAX_BLOCKED }, (_, i) => ({ ...blockedRun, run: i + 1 }));
    const p = plan(withRuns(...loop), asked, NOW);
    assert.equal(p.wait, "answer-loop");
    assert.deepEqual(waitOf(p), {
      type: "wait",
      issue: ISSUE,
      reason: "answer-loop",
      labelWritten: false,
      run: MAX_BLOCKED,
      sha: null,
    });
  });

  it("理由のラベルを持たない人待ち（missing）が、合図がそろって解けた: 外し終えたとして解く", () => {
    const missing: WaitRow = {
      ...answerWait,
      reason: "missing",
      releasedAt: null,
      labelClearedAt: null,
    };
    const l: Ledger = { ...withRuns(blockedRun), waits: [answerWait, missing] };
    const p = plan(l, observed(), NOW);
    assert.deepEqual(
      p.actions.find((a) => a.type === "unwait"),
      { type: "unwait", issue: ISSUE, labelCleared: true },
    );
  });
});
