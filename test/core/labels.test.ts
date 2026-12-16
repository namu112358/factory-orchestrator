/**
 * ラベルを本番の組にそろえる（Issue #66）の決まり。
 * 着手の合図（status:ready と implement:auto）・人の番のラベル（needs:answer・needs:help）・implement:interactive・
 * 人の番からの戻し方（resume）・整える仕事の終わり方・旧ラベルの読み替えと写し、を確かめる。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { expire } from "../../src/core/deadline.ts";
import { isLabelSync, labelNames } from "../../src/core/dispatch.ts";
import { toTurnEvent } from "../../src/core/github.ts";
import {
  LABELS,
  labelFlags,
  normalizeLabel,
  OLD_LABELS,
  startSignal,
} from "../../src/core/labels.ts";
import { reconcile, relabels } from "../../src/core/reconcile.ts";
import {
  MAX_FIXES,
  OUTSIDE_DEADLINE_MS,
  STATUS_LABELS,
  WRITTEN_LABELS,
} from "../../src/core/rules.ts";
import {
  DONE_OUTCOMES,
  finishRun,
  labelsFit,
  outcomeFits,
  parseDoneInput,
} from "../../src/core/run.ts";
import { statusAction } from "../../src/core/step.ts";
import { decide } from "../../src/core/turn.ts";
import type { IssueState, TurnEvent } from "../../src/core/types.ts";
import { stateOf, type StateInput } from "./states.ts";

const T = Date.UTC(2026, 11, 15, 1, 0, 0);
const MIN = 60_000;

const state = (o: StateInput = {}): IssueState => stateOf(7, o);

/** Issue のラベルの出来事（labels は付けた・外した後の一覧） */
const labelEvent = (
  action: "labeled" | "unlabeled",
  label: string,
  labels: string[],
  login = "someone",
) =>
  toTurnEvent(
    "issues",
    {
      action,
      issue: { number: 7, labels: labels.map((name) => ({ name })) },
      label: { name: label },
      sender: { login },
    },
    T,
  )?.event ?? null;

describe("ラベルの読み方（core/labels.ts）", () => {
  it("着手の合図は、status:ready と implement:auto がそろい、implement:interactive と needs:* が無いときだけ", () => {
    const go = (labels: string[]) => startSignal(labelFlags(labels));
    assert.equal(go(["status:ready"]), false, "status:ready だけ");
    assert.equal(go(["implement:auto"]), false, "implement:auto だけ");
    assert.equal(go(["status:ready", "implement:auto"]), true);
    for (const held of ["implement:interactive", "needs:answer", "needs:help"]) {
      assert.equal(go(["status:ready", "implement:auto", held]), false, held);
    }
  });

  it("旧ラベルは、新しいラベルとして読む", () => {
    assert.equal(normalizeLabel("refine:auto"), "refine");
    assert.equal(normalizeLabel("status:blocked-question"), "needs:answer");
    assert.equal(normalizeLabel("status:needs-human"), "needs:help");
    assert.equal(normalizeLabel("status:ready"), "status:ready");
    assert.deepEqual(labelFlags(["refine:auto", "status:blocked-question", "status:needs-human"]), {
      refine: true,
      ready: false,
      auto: false,
      interactive: false,
      answer: true,
      help: true,
    });
  });

  it("番のラベルの写しは、付ける 1 つのほかの番のラベルと旧ラベルを外す。implement:* は外さない", () => {
    const action = statusAction(7, "needs:help");
    assert.deepEqual(action, {
      type: "label",
      issue: 7,
      add: ["needs:help"],
      remove: [
        "status:ready",
        "status:in-progress",
        "needs:answer",
        "refine",
        "refine:auto",
        "status:blocked-question",
        "status:needs-human",
      ],
    });
    assert.ok(STATUS_LABELS.every((l) => !l.startsWith("implement:")));
    assert.ok(
      isLabelSync({ issue: 7, add: ["status:ready", "implement:auto"], remove: [], seq: 1 }),
    );
    assert.ok(!isLabelSync({ issue: 7, add: ["type:feat"], remove: [], seq: 1 }));
  });
});

describe("GitHub の出来事 → 番の出来事（ラベル）", () => {
  it("合図に関わるラベルを付けた・外したときは、そろったかで ready か unready", () => {
    assert.equal(labelEvent("labeled", "status:ready", ["status:ready"])?.type, "unready");
    assert.equal(
      labelEvent("labeled", "implement:auto", ["status:ready", "implement:auto"])?.type,
      "ready",
    );
    assert.equal(labelEvent("unlabeled", "implement:auto", ["status:ready"])?.type, "unready");
    assert.equal(
      labelEvent("labeled", "implement:interactive", [
        "status:ready",
        "implement:auto",
        "implement:interactive",
      ])?.type,
      "unready",
    );
    assert.equal(
      labelEvent("unlabeled", "implement:interactive", ["status:ready", "implement:auto"])?.type,
      "ready",
    );
  });

  it("needs:answer を付けた → blocked、needs:help を付けた → hold（旧ラベルも）", () => {
    assert.equal(labelEvent("labeled", "needs:answer", ["needs:answer"])?.type, "blocked");
    assert.equal(labelEvent("labeled", "status:blocked-question", [])?.type, "blocked");
    assert.equal(labelEvent("labeled", "needs:help", ["needs:help"])?.type, "hold");
    assert.equal(labelEvent("labeled", "status:needs-human", [])?.type, "hold");
  });

  it("needs:* を外して、もう残っていない → resume（refine があれば refine）。残っていれば直さない", () => {
    assert.deepEqual(labelEvent("unlabeled", "needs:answer", ["implement:auto"]), {
      type: "resume",
      auto: true,
      ready: false,
      at: T,
    });
    assert.deepEqual(
      labelEvent("unlabeled", "status:needs-human", ["implement:auto", "implement:interactive"]),
      { type: "resume", auto: false, ready: false, at: T },
    );
    assert.equal(labelEvent("unlabeled", "needs:help", ["refine"])?.type, "refine");
    assert.equal(labelEvent("unlabeled", "needs:answer", ["needs:help"]), null);
    assert.equal(labelEvent("unlabeled", "needs:answer", ["status:needs-human"]), null);
  });

  it("refine は、人の番のラベルが残っていれば直さない。旧ラベルと両方あれば、片方を外しても unrefine にしない", () => {
    assert.equal(labelEvent("labeled", "refine", ["refine"])?.type, "refine");
    assert.equal(labelEvent("labeled", "refine:auto", ["refine:auto"])?.type, "refine");
    assert.equal(labelEvent("labeled", "refine", ["refine", "needs:answer"]), null);
    assert.equal(labelEvent("unlabeled", "refine:auto", ["refine"]), null);
    assert.equal(labelEvent("unlabeled", "refine", [])?.type, "unrefine");
  });

  it("指揮が書くラベル（implement:* と旧ラベルを含む）の出来事は、送り手で捨てない（こだまは指揮が中身で見分ける。#70）", () => {
    for (const label of WRITTEN_LABELS) {
      for (const action of ["labeled", "unlabeled"] as const) {
        const labels = action === "labeled" ? [label, "implement:auto"] : ["implement:auto"];
        assert.deepEqual(
          labelEvent(action, label, labels, "shared-account"),
          labelEvent(action, label, labels, "someone"),
          `${action}:${label}`,
        );
      }
    }
  });
});

describe("番の移り（resume・hold・人の番の前の仕事）", () => {
  const resume = (o: Partial<Extract<TurnEvent, { type: "resume" }>> = {}): TurnEvent => ({
    type: "resume",
    auto: true,
    ready: false,
    at: T,
    ...o,
  });

  it("整えの途中の人の番: 整えの待ちにし、refine を写す", () => {
    const r = decide(state({ turn: "human", run: 1, work: "refine" }), resume({ auto: false }));
    assert.equal(r.accepted, true);
    assert.equal(r.state.turn, "waiting");
    assert.equal(r.state.work, "refine");
    assert.equal(r.state.waitingSince, T);
    assert.deepEqual(r.actions, [statusAction(7, "refine")]);
  });

  it("実装・直しの途中の人の番: implement:auto があれば、その仕事の待ちにし、status:ready を写す。無ければ戻らず、理由をコメントで書く", () => {
    for (const work of ["implement", "fix"] as const) {
      const human = state({ turn: "human", run: 2, work });
      const r = decide(human, resume());
      assert.equal(r.state.turn, "waiting", work);
      assert.equal(r.state.work, work, "前の仕事のまま");
      assert.deepEqual(r.actions, [statusAction(7, "status:ready")]);
      const stay = decide(human, resume({ auto: false }));
      assert.equal(stay.state.turn, "human", work);
      assert.deepEqual(stay.actions, [{ type: "comment", issue: 7, note: "no-auto" }], work);
    }
  });

  it("まだ一度も着手していない: 合図がそろっていれば実装の待ち（ラベルは写さない）。そろっていなければ何もしない", () => {
    const r = decide(state(), resume({ ready: true }));
    assert.equal(r.state.turn, "waiting");
    assert.equal(r.state.work, "implement");
    assert.deepEqual(r.actions, []);
    assert.equal(decide(state(), resume()).accepted, false);
  });

  it("人の番でないとき・前の決まりの直し待ちでは、何もしない", () => {
    for (const turn of ["waiting", "ai", "outside"] as const) {
      assert.equal(decide(state({ turn, run: 1 }), resume()).accepted, false, turn);
    }
    const fixWait = state({ turn: "human", run: 1, deadline: T + MIN });
    assert.equal(decide(fixWait, resume()).accepted, false);
  });

  it("hold: 待ちの番（整えも）・まだ取られていない回を人の番に戻す。取った後・外の番は動かさない", () => {
    for (const work of ["refine", "implement"] as const) {
      const r = decide(state({ turn: "waiting", work, waitingSince: T }), { type: "hold", at: T });
      assert.equal(r.state.turn, "human", work);
      assert.deepEqual(r.actions, [], "ラベルは写さない（人が付けたものが残る）");
    }
    const unclaimed = state({ turn: "ai", run: 1, deadline: T + MIN });
    assert.equal(decide(unclaimed, { type: "hold", at: T }).state.turn, "human");
    const claimed = state({ turn: "ai", run: 1, claimed: true });
    assert.equal(decide(claimed, { type: "hold", at: T }).accepted, false);
    assert.equal(
      decide(state({ turn: "outside", run: 1 }), { type: "hold", at: T }).accepted,
      false,
    );
  });

  it("外の番から人の番にしたときの前の仕事は fix（PR が閉じたときだけ implement）", () => {
    const outside = state({ turn: "outside", run: 3, work: "implement", deadline: T + MIN });
    assert.equal(decide(outside, { type: "blocked", at: T }).state.work, "fix");
    assert.equal(decide(outside, { type: "check-halted", at: T }).state.work, "fix");
    assert.equal(decide(outside, { type: "pr-closed", at: T }).state.work, "implement");
    const limit = state({ turn: "outside", run: 3, work: "fix", fixes: MAX_FIXES });
    const r = decide(limit, { type: "ci-failed", at: T });
    assert.equal(r.state.turn, "human");
    assert.equal(r.state.work, "fix");
    assert.deepEqual(r.actions, [statusAction(7, "needs:help")]);
    const expired = expire(
      state({ turn: "outside", run: 3, expired: 1, deadline: T }),
      T + OUTSIDE_DEADLINE_MS,
    );
    assert.equal(expired.state.turn, "human");
    assert.equal(expired.state.work, "fix");
    // Approve 待ちの前の決まりの期限は、消すだけ（人の番にしない。Issue #122）
    const merging = expire(state({ turn: "outside", run: 3, passed: true, deadline: T }), T);
    assert.equal(merging.state.turn, "outside");
    assert.equal(merging.state.deadline, null);
    assert.deepEqual(merging.actions, []);
  });

  it("直しの途中で人の番になった Issue に合図をそろえ直したら、実装ではなく直しの待ちにする（2 つめの PR を作らない）", () => {
    const human = state({ turn: "human", run: 3, work: "fix" });
    const r = decide(human, { type: "ready", at: T });
    assert.equal(r.state.turn, "waiting");
    assert.equal(r.state.work, "fix");
    const refined = decide(state({ turn: "human", run: 1, work: "refine" }), {
      type: "ready",
      at: T,
    });
    assert.equal(refined.state.work, "implement", "整えの途中からは、今までどおり実装へ");
  });

  it("人の番（前の仕事が fix）の間に PR が閉じたら、前の仕事を implement にし、resume で実装の待ちに戻す", () => {
    const human = state({ turn: "human", run: 3, work: "fix" });
    const closed = decide(human, { type: "pr-closed", at: T });
    assert.equal(closed.accepted, true);
    assert.equal(closed.state.turn, "human");
    assert.equal(closed.state.work, "implement");
    assert.deepEqual(closed.actions, [], "ラベルは写さない");
    const resumed = decide(closed.state, { type: "resume", auto: true, ready: false, at: T + MIN });
    assert.equal(resumed.state.turn, "waiting");
    assert.equal(resumed.state.work, "implement");
    const fixWait = state({ turn: "human", run: 1, work: "fix", deadline: T + MIN });
    assert.equal(
      decide(fixWait, { type: "pr-closed", at: T }).accepted,
      false,
      "前の決まりの直し待ちは変えない",
    );
  });

  it("直しの待ち（待ちの番で次の仕事が fix）の間に PR が閉じたら、次の仕事を implement にする（番は待ちのまま）", () => {
    const waiting = state({ turn: "waiting", run: 4, work: "fix", waitingSince: T });
    const r = decide(waiting, { type: "pr-closed", at: T + MIN });
    assert.equal(r.accepted, true);
    assert.equal(r.state.turn, "waiting");
    assert.equal(r.state.work, "implement");
    assert.deepEqual(r.actions, []);
  });

  it("整えの途中の人の番でも、合図がそろっていれば resume で実装の待ち（合図と needs:* の外しの順に依らない）", () => {
    const human = state({ turn: "human", run: 1, work: "refine" });
    const r = decide(human, { type: "resume", auto: true, ready: true, at: T });
    assert.equal(r.state.turn, "waiting");
    assert.equal(r.state.work, "implement");
    assert.deepEqual(r.actions, [], "合図のラベルは人が付けたもの");
    // 逆の順（needs:* を外して整えの待ち → 合図をそろえる）も、実装の待ちになる
    const refineWait = decide(human, { type: "resume", auto: true, ready: false, at: T }).state;
    assert.equal(decide(refineWait, { type: "ready", at: T + MIN }).state.work, "implement");
  });

  it("blocked は needs:answer、失敗・上限は needs:help を写す", () => {
    const working = state({ turn: "ai", run: 1, claimed: true, deadline: T + MIN });
    assert.deepEqual(finishRun(working, 1, "blocked", T).actions, [
      statusAction(7, "needs:answer"),
    ]);
    assert.deepEqual(finishRun(working, 1, "failed", T).actions, [statusAction(7, "needs:help")]);
  });

  it("回を取ったら、status:in-progress だけにする（refine も外す）", () => {
    const r = decide(state({ turn: "ai", run: 1, work: "refine", deadline: T + MIN }), {
      type: "claim",
      run: 1,
      at: T,
    });
    assert.deepEqual(r.actions, [statusAction(7, "status:in-progress")]);
    assert.ok(statusAction(7, "status:in-progress").type === "label");
    assert.ok(
      (statusAction(7, "status:in-progress") as { remove: string[] }).remove.includes("refine"),
    );
  });
});

describe("整える仕事の終わり方（/done の refined・refined-interactive）", () => {
  const refining = state({ turn: "ai", run: 1, work: "refine", claimed: true, deadline: T });

  it("refined: 実装の待ち・status:ready と implement:auto を写す", () => {
    const r = finishRun(refining, 1, "refined", T + MIN);
    assert.equal(r.state.turn, "waiting");
    assert.equal(r.state.work, "implement");
    assert.deepEqual(r.actions, [statusAction(7, "status:ready", ["implement:auto"])]);
  });

  it("refined-interactive: 人の番（次の仕事は実装）・status:ready と implement:interactive を写す。起動しない", () => {
    const r = finishRun(refining, 1, "refined-interactive", T + MIN);
    assert.equal(r.accepted, true);
    assert.equal(r.state.turn, "human");
    assert.equal(r.state.work, "implement");
    assert.deepEqual(r.actions, [statusAction(7, "status:ready", ["implement:interactive"])]);
    assert.ok(r.actions.every((a) => a.type !== "fire"));
    assert.equal(
      finishRun(state({ turn: "ai", run: 1, claimed: true }), 1, "refined-interactive", T).accepted,
      false,
      "実装の回では受けない",
    );
  });

  it("refined-interactive は整えの仕事だけが受け、/done の本文として読める", () => {
    assert.ok(DONE_OUTCOMES.includes("refined-interactive"));
    assert.equal(outcomeFits("refine", "refined-interactive"), true);
    for (const job of ["implement", "fix", "rereview"] as const) {
      assert.equal(outcomeFits(job, "refined-interactive"), false, job);
    }
    assert.deepEqual(parseDoneInput({ issue: 7, run: 1, outcome: "refined-interactive" }), {
      issue: 7,
      run: 1,
      outcome: "refined-interactive",
    });
  });

  it("写しが今の番に合うか: interactive の写しは人の番で、auto の写しは実装の待ちで合う", () => {
    const interactive = ["status:ready", "implement:interactive"] as const;
    const auto = ["status:ready", "implement:auto"] as const;
    const humanImplement = state({ turn: "human", run: 1, work: "implement" });
    const waitingImplement = state({ turn: "waiting", run: 1, work: "implement", waitingSince: T });
    assert.equal(labelsFit(humanImplement, [...interactive]), true);
    assert.equal(labelsFit(waitingImplement, [...interactive]), false);
    assert.equal(labelsFit(waitingImplement, [...auto]), true);
    assert.equal(labelsFit(humanImplement, [...auto]), false);
    assert.equal(
      labelsFit(state({ turn: "waiting", work: "refine", waitingSince: T }), ["refine"]),
      true,
    );
    assert.equal(labelsFit(humanImplement, ["refine"]), false);
    assert.equal(labelsFit(humanImplement, []), true, "外すだけの写し（旧ラベルの写し）");
  });
});

describe("毎時の突き合わせ（ラベル）", () => {
  const view = (labels: string[]) => ({ issues: [{ issue: 7, labels }], closed: [], prs: [] });
  const reasons = (s: IssueState, labels: string[]) =>
    reconcile([s], view(labels), T).map((f) => [f.kind, f.reason, f.to]);
  const waiting = (work: IssueState["work"]) =>
    state({ turn: "waiting", run: 1, work, waitingSince: T - MIN });

  it("待ちで needs:help → hold、needs:answer → blocked（旧ラベルも）", () => {
    for (const work of ["refine", "implement"] as const) {
      assert.deepEqual(
        reasons(waiting(work), ["refine", "status:ready", "implement:auto", "needs:help"]),
        [["fix", "hold", "human"]],
      );
      assert.deepEqual(reasons(waiting(work), ["status:blocked-question"]), [
        ["fix", "blocked", "human"],
      ]);
    }
  });

  it("実装・直しの待ちで、合図がそろっていない（status:ready だけ・interactive がある）→ unready", () => {
    for (const work of ["implement", "fix"] as const) {
      assert.deepEqual(reasons(waiting(work), ["status:ready"]), [["fix", "unready", "human"]]);
      assert.deepEqual(
        reasons(waiting(work), ["status:ready", "implement:auto", "implement:interactive"]),
        [["fix", "unready", "human"]],
      );
      assert.deepEqual(reasons(waiting(work), ["status:ready", "implement:auto"]), []);
    }
  });

  it("まだ着手していない人の番は、合図がそろったときだけ ready。旧ラベル refine:auto は refine として読む", () => {
    assert.deepEqual(reasons(state(), ["status:ready"]), []);
    assert.deepEqual(reasons(state(), ["status:ready", "implement:auto"]), [
      ["fix", "ready", "waiting"],
    ]);
    assert.deepEqual(reasons(state(), ["status:ready", "implement:auto", "needs:help"]), []);
    assert.deepEqual(reasons(state(), ["refine:auto"]), [["fix", "refine", "waiting"]]);
  });

  it("整えの待ちで、指揮が写した refine をまだ書いていなければ、refine が無くても記録だけ", () => {
    const s = waiting("refine");
    const unwritten = reconcile([s], view([]), T, new Map(), new Map([[7, null]]));
    assert.deepEqual(
      unwritten.map((f) => [f.kind, f.reason]),
      [["record", "refine-unwritten"]],
    );
    const written = reconcile([s], view([]), T, new Map(), new Map([[7, T - MIN]]));
    assert.deepEqual(
      written.map((f) => [f.kind, f.reason]),
      [["fix", "unrefine"]],
    );
  });
});

describe("毎時の突き合わせ（PR が閉じた Webhook を落とした）", () => {
  const closedPr = {
    pr: 81,
    issue: 7,
    open: false,
    draft: true,
    merged: false,
    sha: "a",
    ci: "unknown" as const,
  };
  const view = (prs: (typeof closedPr)[]) => ({
    issues: [{ issue: 7, labels: ["implement:auto"] }],
    closed: [],
    prs,
  });

  it("前の仕事・次の仕事が fix の人の番・待ちの番で、開いた PR が無く閉じた PR がある → pr-closed で implement に替える", () => {
    for (const s of [
      state({ turn: "human", run: 4, work: "fix" }),
      state({ turn: "waiting", run: 4, work: "fix", waitingSince: T - MIN }),
    ]) {
      const [f] = reconcile([s], view([closedPr]), T);
      assert.equal(f?.kind, "fix", s.turn);
      assert.equal(f?.reason, "pr-closed");
      assert.equal(decide(s, f!.event!).state.work, "implement");
    }
  });

  it("開いた PR がある・PR を読めていない・前の仕事が fix でないときは、直さない", () => {
    const human = state({ turn: "human", run: 4, work: "fix" });
    assert.deepEqual(
      reconcile([human], view([closedPr, { ...closedPr, pr: 82, open: true }]), T),
      [],
    );
    assert.deepEqual(reconcile([human], view([]), T), []);
    assert.deepEqual(
      reconcile([state({ turn: "human", run: 4, work: "implement" })], view([closedPr]), T),
      [],
    );
  });
});

describe("ラベルの写しの答え（labelNames）", () => {
  it("POST の答えからラベルの名前を取り出す。読めなければ null", () => {
    assert.deepEqual(labelNames([{ name: "a" }, { name: "b", color: "000000" }]), ["a", "b"]);
    assert.equal(labelNames({ message: "x" }), null);
    assert.equal(labelNames([{ id: 1 }]), null);
    assert.equal(labelNames(null), null);
  });
});

describe("旧ラベルの写し（突き合わせの relabels）", () => {
  const issue = (n: number, labels: string[]) => ({ issue: n, labels });

  it("人の番の旧ラベルは新しいラベルに写し、番に合わない旧ラベルは外すだけ", () => {
    const states = [
      state({ issue: 1, turn: "human", run: 1 }),
      state({ issue: 2, turn: "ai", run: 1, claimed: true }),
      state({ issue: 3, turn: "waiting", run: 0, work: "refine", waitingSince: T }),
      state({ issue: 4, turn: "ai", run: 1, work: "refine", claimed: true }),
      state({ issue: 6, turn: "human", run: 1 }),
    ];
    const issues = [
      issue(6, ["status:needs-human", "needs:help"]),
      issue(1, ["status:blocked-question", "implement:auto"]),
      issue(2, ["status:needs-human", "status:in-progress"]),
      issue(3, ["refine:auto"]),
      issue(4, ["refine:auto", "status:in-progress"]),
      issue(5, ["refine:auto"]),
      issue(8, ["status:ready", "implement:auto"]),
    ];
    assert.deepEqual(relabels(states, issues), [
      { issue: 1, add: ["needs:answer"], remove: ["status:blocked-question"] },
      { issue: 2, add: [], remove: ["status:needs-human"] },
      { issue: 3, add: ["refine"], remove: ["refine:auto"] },
      { issue: 4, add: [], remove: ["refine:auto"] },
      { issue: 5, add: ["refine"], remove: ["refine:auto"] },
      { issue: 6, add: [], remove: ["status:needs-human"] },
    ]);
  });

  it("旧ラベルの一覧は 3 つで、どれも外す写しに入る", () => {
    assert.deepEqual(Object.keys(OLD_LABELS).sort(), [
      "refine:auto",
      "status:blocked-question",
      "status:needs-human",
    ]);
    for (const old of Object.keys(OLD_LABELS)) assert.ok((STATUS_LABELS as string[]).includes(old));
  });
});

describe("docs/labels.md", () => {
  const doc = readFileSync(new URL("../../docs/labels.md", import.meta.url), "utf8");

  it("係が書くラベルのすべてについて、作るコマンド（名前・説明・色）がある", () => {
    for (const label of Object.values(LABELS)) {
      assert.match(
        doc,
        new RegExp(`-f name='${label}' -f color='[0-9a-f]{6}' -f description='[^']+'`),
        label,
      );
    }
  });
});
