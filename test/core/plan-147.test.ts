/**
 * AI の回が終わった後に state:working が残る。台帳は applyPlan（src/director/core/plan-ledger.ts）で書き換え、
 * GitHub への書き込みは今の姿に当てて、plan を順に呼ぶ。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { labelOf } from "../../src/director/core/label-of.ts";
import { applyPlan, emptyLedger } from "../../src/director/core/plan-ledger.ts";
import {
  plan,
  type Ledger,
  type Plan,
  type PlanAction,
  type PlanOptions,
  type RunRow,
  type WaitRow,
} from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import type { Observed, ObservedPull } from "../../src/github/core/observe.ts";

const T0 = Date.UTC(2026, 11, 16, 0, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const ISSUE = 7;
const GO = [LABELS.implement];

const observed = (o: Partial<Observed> = {}): Observed => ({
  issue: ISSUE,
  open: true,
  closedAt: null,
  labels: [],
  assignees: [],
  status: null,
  fields: {},
  pull: null,
  ...o,
});

const merged = (): ObservedPull => ({
  number: 20,
  state: "merged",
  draft: false,
  headSha: "a1",
  closedAt: T0 + 2 * HOUR,
  ci: { state: "success", completedAt: T0 + HOUR },
  review: { state: "success", completedAt: T0 + HOUR },
  changesRequestedAt: null,
  conflict: false,
  reopenedAt: null,
  conflictPending: false,
  queueFailed: false,
  queueLeft: false,
  behind: false,
});

const run = (o: Partial<RunRow> & Pick<RunRow, "run" | "job">): RunRow => ({
  owner: null,
  pr: null,
  sha: null,
  requestedAt: T0,
  firedAt: T0,
  claimedAt: T0 + MIN,
  aliveAt: null,
  end: null,
  endedAt: null,
  madePr: null,
  ...o,
});

const withRuns = (...runs: RunRow[]): Ledger => ({ ...emptyLedger(ISSUE), runs });

const labelWrites = (p: Plan) =>
  p.actions.filter((a): a is Extract<PlanAction, { type: "labels" }> => a.type === "labels");
const fires = (p: Plan) =>
  p.actions.filter((a): a is Extract<PlanAction, { type: "fire" }> => a.type === "fire");
const types = (p: Plan) => p.actions.map((a) => a.type);

/** オーケストレーターの labelWritten の代わり */
const labelsWritten = (l: Ledger, at: number): Ledger => ({
  ...l,
  waits: l.waits.map((w) => (w.labelWrittenAt === null ? { ...w, labelWrittenAt: at } : w)),
});

/** 1 回見直して、台帳と GitHub への書き込み（ラベル）を当てる */
function step(l: Ledger, o: Observed, now: number, options: PlanOptions = {}) {
  const p = plan(l, o, now, options);
  let labels = [...o.labels];
  for (const a of labelWrites(p)) {
    labels = [...labels.filter((x) => !a.remove.includes(x)), ...a.add];
  }
  return { p, ledger: applyPlan(l, p.actions, now), observed: { ...o, labels } };
}

describe("labelOf: AI の回の後の state:working（Issue #147）", () => {
  it("AI の回が無い（none）: 人待ち（理由のラベルなし）・人が進めているは触らない", () => {
    assert.deepEqual(labelOf("human-driven", null), { kind: "keep" });
    assert.deepEqual(labelOf("human-wait", null), { kind: "keep" });
  });

  it("AI の回がある（ran）: state:working だけを外す。理由のラベルを書く人待ちは今のまま", () => {
    const drop = { kind: "drop", labels: [LABELS.working] };
    assert.deepEqual(labelOf("human-driven", null, undefined, "ran"), drop);
    assert.deepEqual(labelOf("human-wait", null, undefined, "ran"), drop);
    assert.deepEqual(labelOf("human-wait", "help", undefined, "ran"), {
      kind: "set",
      label: LABELS.help,
      also: [],
    });
  });

  it("AI が作った PR がマージされた（merged）: state:working と next:implement を外す", () => {
    assert.deepEqual(labelOf("human-driven", null, undefined, "merged"), {
      kind: "drop",
      labels: [LABELS.working, LABELS.implement],
    });
    // 人待ち pr-merged の間も、next:implement を一緒に外す
    assert.deepEqual(labelOf("human-wait", "help", undefined, "merged"), {
      kind: "set",
      label: LABELS.help,
      also: [LABELS.implement],
    });
  });
});

describe("AI の回が作った PR がマージされ、Issue が開いたまま（#143 の場面）", () => {
  const l = withRuns(
    run({ run: 1, job: "refine", end: "refined", endedAt: T0 + 10 * MIN }),
    run({
      run: 2,
      job: "implement",
      requestedAt: T0 + 20 * MIN,
      end: "pr-created",
      endedAt: T0 + HOUR,
      madePr: 20,
    }),
  );
  const o = observed({ labels: [...GO, LABELS.working], pull: merged() });

  it("state:working と next:implement を 1 度だけ外し、起動しない。人待ち pr-merged を解いてから、仕事のまとまりを終える", () => {
    // まず人待ち pr-merged（state:needs-help）にして知らせる
    const first = step(l, o, T0 + 3 * HOUR);
    assert.equal(first.p.phase, "human-wait");
    assert.equal(first.p.wait, "pr-merged");
    assert.deepEqual(fires(first.p), []);
    assert.deepEqual(labelWrites(first.p), [
      {
        type: "labels",
        issue: ISSUE,
        add: [LABELS.help],
        remove: [LABELS.implement, LABELS.working],
      },
    ]);
    // 人待ちの間は、まとまりを閉じない
    assert.ok(!types(first.p).includes("close"));
    assert.deepEqual(first.observed.labels, [LABELS.help]);
    const written = labelsWritten(first.ledger, T0 + 3 * HOUR);
    const held = plan(written, first.observed, T0 + 3 * HOUR + MIN);
    assert.equal(held.wait, "pr-merged");
    assert.deepEqual(held.actions, []);

    // 人が state:needs-help を外した: 解いて、まとまりを終える。同じ回・頭では出し直さない。ラベルはもう書かない
    const released = { ...first.observed, labels: [] };
    const second = step(written, released, T0 + 4 * HOUR);
    assert.equal(second.p.phase, "human-driven");
    assert.deepEqual(second.p.actions, [
      { type: "unwait", issue: ISSUE, labelCleared: true },
      { type: "close", issue: ISSUE },
    ]);
    assert.equal(second.ledger.closedAt, T0 + 4 * HOUR);

    // その後の見直し: 何もしない（Issue は閉じない）
    const third = step(second.ledger, second.observed, T0 + 4 * HOUR);
    assert.equal(third.p.phase, "human-driven");
    assert.deepEqual(third.p.actions, []);

    // 人が着手の合図を付け直した: 新しいまとまりとして実装を起動する
    const again = plan(third.ledger, { ...third.observed, labels: GO }, T0 + 5 * HOUR);
    assert.equal(again.phase, "implement-wait");
    assert.deepEqual(
      fires(again).map((a) => [a.job, a.run]),
      [["implement", 3]],
    );
  });

  it("ラベルの書き込みが届く前の見直し: 同じ差分のまま起動しない（送り直すかはオーケストレーターが決める）", () => {
    const first = plan(l, o, T0 + 3 * HOUR);
    const ledger = applyPlan(l, first.actions, T0 + 3 * HOUR);
    const before = plan(ledger, o, T0 + 3 * HOUR + MIN);
    assert.deepEqual(fires(before), []);
    assert.deepEqual(labelWrites(before), labelWrites(first));
    assert.ok(!types(before).includes("close"));
  });

  it("next:implement が初めから無い: state:working を外して人待ち pr-merged。解いた見直しでまとまりを終える", () => {
    const first = step(l, { ...o, labels: [LABELS.working] }, T0 + 3 * HOUR);
    assert.equal(first.p.wait, "pr-merged");
    assert.deepEqual(labelWrites(first.p), [
      { type: "labels", issue: ISSUE, add: [LABELS.help], remove: [LABELS.working] },
    ]);
    assert.ok(!types(first.p).includes("close"));
    const written = labelsWritten(first.ledger, T0 + 3 * HOUR);
    const second = step(written, { ...first.observed, labels: [] }, T0 + 4 * HOUR);
    assert.ok(types(second.p).includes("close"));
    assert.deepEqual(plan(second.ledger, second.observed, T0 + 5 * HOUR).actions, []);
  });
});

describe("リファインメントの回が整って終わる（#144・#353 の場面）", () => {
  const l = withRuns(run({ run: 1, job: "refine", end: "refined", endedAt: T0 + 10 * MIN }));

  it("refined: 自動で書き足す next:implement を付いたものとして決め、実装の待ちに進む（人の番にしない）", () => {
    // /done の refined の後: 自動で next:implement を書き足す（オーケストレーターが adding で渡す）
    const first = step(l, observed({ labels: [LABELS.working] }), T0 + 11 * MIN, {
      adding: [LABELS.implement],
    });
    assert.equal(first.p.phase, "implement-wait");
    assert.equal(first.p.wait, null);
    assert.deepEqual(
      fires(first.p).map((a) => [a.job, a.run]),
      [["implement", 2]],
    );
    // 書くことの差分は本当の今の姿と比べる（書き足すラベルはオーケストレーターが足す。plan は state:working を外すだけ）
    assert.deepEqual(labelWrites(first.p), [
      { type: "labels", issue: ISSUE, add: [], remove: [LABELS.working] },
    ]);
    assert.ok(!types(first.p).includes("tell"));
    assert.ok(!types(first.p).includes("wait"));

    // ラベルを書き終えた後の見直し: 人待ちにしない・知らせない
    const written = { ...first.observed, labels: GO };
    const second = plan(first.ledger, written, T0 + 12 * MIN);
    assert.notEqual(second.phase, "human-wait");
    assert.ok(!types(second).includes("tell"));
  });

  it("今の姿にもうあるラベルは、書き足すものとして重ねない", () => {
    const p = plan(l, observed({ labels: [...GO, LABELS.working] }), T0 + 11 * MIN, {
      adding: [LABELS.implement],
    });
    assert.equal(p.phase, "implement-wait");
    assert.deepEqual(labelWrites(p), [
      { type: "labels", issue: ISSUE, add: [], remove: [LABELS.working] },
    ]);
  });

  it("refined-interactive: 自動で書き足す next:human を付いたものとして決め、人が進めている（起動しない）", () => {
    const li = withRuns(
      run({ run: 1, job: "refine", end: "refined-interactive", endedAt: T0 + 10 * MIN }),
    );
    const p = plan(li, observed({ labels: [LABELS.working] }), T0 + 11 * MIN, {
      adding: [LABELS.human],
    });
    assert.equal(p.phase, "human-driven");
    assert.deepEqual(fires(p), []);
    assert.ok(!types(p).includes("tell"));
    assert.deepEqual(labelWrites(p), [
      { type: "labels", issue: ISSUE, add: [], remove: [LABELS.working] },
    ]);
  });

  it("書き終えた後に人が next:implement を外した: 足りないものを知らせる（人が着手の合図を崩した）", () => {
    const p = plan(l, observed({ labels: [LABELS.working] }), T0 + 11 * MIN);
    assert.equal(p.wait, "missing");
    assert.deepEqual(
      p.actions.find((a) => a.type === "tell"),
      { type: "tell", issue: ISSUE, missing: [LABELS.implement] },
    );
  });

  it("Issue が閉じていれば、書き足すラベルがあっても終わり（着手の合図を付けない）", () => {
    const p = plan(l, observed({ open: false, closedAt: T0 + 11 * MIN }), T0 + 12 * MIN, {
      adding: [LABELS.implement],
    });
    assert.equal(p.phase, "done");
    assert.deepEqual(fires(p), []);
  });
});

describe("足りないものの人待ちを人が解いた後、合図のラベルも PR も無い（#1416 の場面）", () => {
  const refined = run({ run: 1, job: "refine", end: "refined", endedAt: T0 + 10 * MIN });
  const released: WaitRow = {
    reason: "missing",
    since: T0 + 11 * MIN,
    labelWrittenAt: null,
    releasedAt: T0 + 20 * MIN,
    labelClearedAt: T0 + 20 * MIN,
    run: 1,
    sha: null,
    toldAt: T0 + 11 * MIN,
  };
  const waitsOf = (p: Plan) =>
    p.actions.flatMap((a) => (a.type === "wait" ? [[a.reason, a.run]] : []));

  it("後の実装の回 2 が止められて終わった: 回 2 の足りないものの人待ちに、新しく入る", () => {
    const stopped = run({
      run: 2,
      job: "implement",
      requestedAt: T0 + 30 * MIN,
      end: "stopped",
      endedAt: T0 + 40 * MIN,
    });
    const l = { ...withRuns(refined, stopped), waits: [released] };
    const p = plan(l, observed(), T0 + HOUR);
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "missing");
    assert.deepEqual(waitsOf(p), [["missing", 2]]);
  });

  it("整えの回 1 のまま: 同じ回の人待ちを出し直さず、人が進めている", () => {
    const p = plan({ ...withRuns(refined), waits: [released] }, observed(), T0 + HOUR);
    assert.equal(p.phase, "human-driven");
    assert.equal(p.wait, null);
    assert.deepEqual(waitsOf(p), []);
  });
});

describe("台帳に回の無い Issue（人が自分で付けた state:working）", () => {
  it("人が進めている: ラベルを書かない", () => {
    const p = plan(emptyLedger(ISSUE), observed({ labels: [LABELS.working] }), T0);
    assert.equal(p.phase, "human-driven");
    assert.deepEqual(p.actions, []);
  });

  it("人が自分で開いた PR がある: ラベルを書かない", () => {
    const open: ObservedPull = { ...merged(), state: "open", closedAt: null };
    const p = plan(
      emptyLedger(ISSUE),
      observed({ labels: [...GO, LABELS.working], pull: open }),
      T0,
    );
    assert.equal(p.phase, "human-driven");
    assert.deepEqual(labelWrites(p), []);
  });

  it("人が state:needs-help を付けた: state:working に触らない", () => {
    const p = plan(emptyLedger(ISSUE), observed({ labels: [LABELS.working, LABELS.help] }), T0);
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "human");
    assert.deepEqual(labelWrites(p), []);
  });
});
