import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { expire } from "../../src/core/deadline.ts";
import { openSlots } from "../../src/core/gate.ts";
import {
  AI_DEADLINE_MS,
  FIX_DEADLINE_MS,
  OUTSIDE_DEADLINE_MS,
  START_DEADLINE_MS,
  WIP_LIMIT,
} from "../../src/core/rules.ts";
import { STATUS_LABELS } from "../../src/core/rules.ts";
import { statusAction } from "../../src/core/step.ts";
import { decide, initialState } from "../../src/core/turn.ts";
import type { IssueState, TurnEvent } from "../../src/core/types.ts";

const T = Date.UTC(2026, 11, 15, 1, 0, 0);
const MIN = 60_000;

const state = (o: Partial<IssueState> = {}): IssueState => ({ ...initialState(7), ...o });
const working = (o: Partial<IssueState> = {}) =>
  state({ turn: "ai", run: 1, claimed: true, deadline: T + AI_DEADLINE_MS, ...o });
const starting = (o: Partial<IssueState> = {}) =>
  state({ turn: "ai", run: 1, claimed: false, deadline: T + 15 * MIN, ...o });
const outside = (o: Partial<IssueState> = {}) =>
  state({ turn: "outside", run: 1, deadline: T + OUTSIDE_DEADLINE_MS, ...o });
const fixWait = (o: Partial<IssueState> = {}) =>
  state({ turn: "human", run: 1, deadline: T + FIX_DEADLINE_MS, ...o });

describe("番の移り（表の行ごと）", () => {
  it("人が status:ready を付けた: 待ちの番になり、待ち始めの時刻を覚える（AI の番にするのは関門）", () => {
    const r = decide(initialState(7), { type: "ready", at: T });
    assert.equal(r.accepted, true);
    assert.deepEqual(r.state, { ...initialState(7), turn: "waiting", waitingSince: T });
    assert.deepEqual(r.actions, [], "写すものは無い");
  });

  it("Routine が回を取った: AI の番のまま AI の番の期限（20 分）にし、status:in-progress を写す", () => {
    const r = decide(starting(), { type: "claim", run: 1, at: T + 5 * MIN });
    assert.equal(r.accepted, true);
    assert.equal(r.state.turn, "ai");
    assert.equal(r.state.claimed, true);
    assert.equal(r.state.deadline, T + 5 * MIN + AI_DEADLINE_MS);
    assert.deepEqual(r.actions, [
      {
        type: "label",
        issue: 7,
        add: ["status:in-progress"],
        remove: [
          "status:ready",
          "needs:answer",
          "needs:help",
          "refine",
          "refine:auto",
          "status:blocked-question",
          "status:needs-human",
        ],
      },
    ]);
  });

  it("知らせ（生存）が届いた: AI の番の期限を、届いた時刻から AI の番の期限（20 分）に延ばす", () => {
    const r = decide(working(), { type: "heartbeat", run: 1, at: T + 10 * MIN });
    assert.equal(r.accepted, true);
    assert.equal(r.state.deadline, T + 10 * MIN + AI_DEADLINE_MS);
    assert.deepEqual(r.actions, []);
    const late = decide(working(), { type: "heartbeat", run: 1, at: T - 60 * MIN });
    assert.equal(late.accepted, false, "遅れて届いた古い知らせでは、期限を縮めない");
  });

  for (const type of ["pr-opened", "pr-ready"] as const) {
    it(`draft の PR ができた・Ready にした（${type}）: 外の番にし、30 分の期限にする`, () => {
      const r = decide(working(), { type, at: T + 10 * MIN });
      assert.equal(r.state.turn, "outside");
      assert.equal(r.state.deadline, T + 10 * MIN + OUTSIDE_DEADLINE_MS);
      assert.equal(r.state.claimed, false);
      assert.deepEqual(r.actions, []);
    });
  }

  it("CI が落ちた: AI の番にし、仕事を直し（fix）にして、回を上げて起動を頼む（#51 から。前は同じ回が直した）", () => {
    const r = decide(outside(), { type: "ci-failed", at: T + 3 * MIN });
    assert.equal(r.state.turn, "ai");
    assert.equal(r.state.work, "fix");
    assert.equal(r.state.claimed, false);
    assert.equal(r.state.run, 2, "新しい回として起動する");
    assert.equal(r.state.fixes, 1);
    assert.equal(r.state.deadline, T + 3 * MIN + START_DEADLINE_MS);
    assert.deepEqual(r.actions, [{ type: "fire", issue: 7, run: 2, job: "fix" }]);
  });

  it("Pullfrog が指摘を出した: CI の失敗と同じく直し（fix）を起動する（#51 から。前は人の番の直し待ちにした）", () => {
    const r = decide(outside(), { type: "review-changes", at: T + 20 * MIN });
    assert.equal(r.state.turn, "ai");
    assert.equal(r.state.work, "fix");
    assert.equal(r.state.run, 2);
    assert.equal(r.state.deadline, T + 20 * MIN + START_DEADLINE_MS);
    assert.deepEqual(r.actions, [{ type: "fire", issue: 7, run: 2, job: "fix" }]);
  });

  it("Pullfrog が通し、人が確かめる PR だった: 人の番にし、期限は無い", () => {
    const r = decide(outside(), { type: "review-passed", humanCheck: true, at: T });
    assert.equal(r.state.turn, "human");
    assert.equal(r.state.deadline, null);
    assert.deepEqual(r.actions, []);
  });

  it("Routine が確認事項で止まった: 人の番にし、status:blocked-question を写す", () => {
    const r = decide(working(), { type: "blocked", at: T });
    assert.equal(r.state.turn, "human");
    assert.equal(r.state.deadline, null);
    assert.deepEqual(r.actions, [
      {
        type: "label",
        issue: 7,
        add: ["needs:answer"],
        remove: [
          "status:ready",
          "status:in-progress",
          "needs:help",
          "refine",
          "refine:auto",
          "status:blocked-question",
          "status:needs-human",
        ],
      },
    ]);
  });

  for (const type of ["merged", "closed"] as const) {
    it(`マージされた・Issue が閉じた（${type}）: 終わりの番にし、期限を消し、番のラベルを外す（#97）`, () => {
      for (const s of [
        working(),
        outside(),
        fixWait(),
        state({ turn: "waiting", waitingSince: T }),
        state({ turn: "human", run: 2, work: "implement" }),
      ]) {
        const r = decide(s, { type, at: T });
        assert.equal(r.state.turn, "done", `${s.turn} から終わりへ`);
        assert.equal(r.state.deadline, null);
        assert.equal(r.state.waitingSince, null);
        assert.deepEqual(r.actions, [
          { type: "label", issue: s.issue, add: [], remove: [...STATUS_LABELS] },
        ]);
      }
    });
  }
});

describe("同じ出来事を 2 回受けたとき", () => {
  it("回を取るのは先の 1 つだけ。2 つめには「取れない」を返し、状態もすることも変えない", () => {
    const claim: TurnEvent = { type: "claim", run: 1, at: T + 5 * MIN };
    const first = decide(starting(), claim);
    const second = decide(first.state, claim);
    assert.equal(first.accepted, true);
    assert.equal(second.accepted, false, "2 つめは取れない");
    assert.deepEqual(second.state, first.state);
    assert.deepEqual(second.actions, []);
    const other = decide(first.state, { type: "claim", run: 1, at: T + 6 * MIN });
    assert.equal(other.accepted, false, "時刻の違う、別のセッションの取りも取れない");
  });

  it("前の回の番号での取りは、取れない（出し直した後に、古い回が遅れて取りに来た）", () => {
    const r = decide(starting({ run: 2 }), { type: "claim", run: 1, at: T });
    assert.equal(r.accepted, false);
    assert.equal(r.state.claimed, false);
  });

  const events: TurnEvent[] = [
    { type: "ready", at: T },
    { type: "heartbeat", run: 1, at: T + MIN },
    { type: "pr-opened", at: T + 2 * MIN },
    { type: "pr-ready", at: T + 3 * MIN },
    { type: "ci-failed", at: T + 4 * MIN },
    { type: "review-changes", at: T + 5 * MIN },
    { type: "review-passed", humanCheck: true, at: T + 6 * MIN },
    { type: "blocked", at: T + 7 * MIN },
    { type: "closed", at: T + 8 * MIN },
  ];
  for (const event of events) {
    it(`${event.type}: 2 回めは状態を変えず、することも出さない`, () => {
      for (const s of [initialState(7), working(), outside(), fixWait()]) {
        const once = decide(s, event);
        const twice = decide(once.state, event);
        assert.equal(twice.accepted, false, `${s.turn} から 2 回`);
        assert.deepEqual(twice.state, once.state);
        assert.deepEqual(twice.actions, []);
      }
    });
  }

  it("待ちの番で status:ready を付け直しても、待ち始めの時刻を変えない（順番を抜かれない）", () => {
    const waiting = state({ turn: "waiting", waitingSince: T });
    assert.equal(decide(waiting, { type: "ready", at: T + 30 * MIN }).accepted, false);
  });
});

describe("終わった Issue に届いた出来事", () => {
  const done = state({ turn: "done", run: 2 });
  const events: TurnEvent[] = [
    { type: "ready", at: T },
    { type: "unready", at: T },
    { type: "claim", run: 2, at: T },
    { type: "heartbeat", run: 2, at: T },
    { type: "pr-opened", at: T },
    { type: "pr-ready", at: T },
    { type: "ci-failed", at: T },
    { type: "review-changes", at: T },
    { type: "review-passed", humanCheck: false, at: T },
    { type: "blocked", at: T },
    { type: "merged", at: T },
    { type: "closed", at: T },
  ];
  for (const event of events) {
    it(`${event.type}: 何もしない（回も取れない）`, () => {
      const r = decide(done, event);
      assert.equal(r.accepted, false);
      assert.deepEqual(r.state, done);
      assert.deepEqual(r.actions, []);
    });
  }
});

describe("表に無い場面は、人の番にするか、何もしない", () => {
  it("番に関係のないラベル（touch）: どの番でも状態を変えず、することも無い（Issue #188）", () => {
    for (const s of [
      initialState(7),
      state({ turn: "waiting", waitingSince: T }),
      starting(),
      working(),
      outside(),
      fixWait(),
      state({ turn: "human", run: 2 }),
    ]) {
      const r = decide(s, { type: "touch", at: T + MIN });
      assert.equal(r.accepted, false, s.turn);
      assert.deepEqual(r.state, s, s.turn);
      assert.deepEqual(r.actions, [], s.turn);
    }
  });

  it("待ちの番で status:ready が外れた: 人の番に戻す（着手させない）", () => {
    const r = decide(state({ turn: "waiting", waitingSince: T }), { type: "unready", at: T });
    assert.equal(r.state.turn, "human");
    assert.equal(r.state.waitingSince, null);
    assert.deepEqual(r.actions, []);
  });

  it("回を取られる前に status:ready が外れた: 人の番にし、後から来た取りは取れない", () => {
    const r = decide(starting(), { type: "unready", at: T });
    assert.equal(r.state.turn, "human");
    assert.equal(r.state.deadline, null);
    assert.equal(decide(r.state, { type: "claim", run: 1, at: T }).accepted, false);
  });

  it("回を取った後に status:ready が外れた: 何もしない（取るときに外すので、ふつうの流れ）", () => {
    assert.equal(decide(working(), { type: "unready", at: T }).accepted, false);
  });

  it("AI・外・直し待ちの番で status:ready が付いた: 何もしない（二重に着手させない）", () => {
    for (const s of [starting(), working(), outside(), fixWait()]) {
      assert.equal(decide(s, { type: "ready", at: T }).accepted, false, s.turn);
    }
  });

  it("人の番（期限なし）で status:ready が付いた: 待ちの番に戻す（止まりからの再開）", () => {
    const stopped = state({ turn: "human", run: 3, expired: 2 });
    const r = decide(stopped, { type: "ready", at: T });
    assert.equal(r.state.turn, "waiting");
    assert.equal(r.state.expired, 0, "番が移ったので、続いた期限切れの数を 0 に戻す");
  });

  it("回を取っていない・別の回の知らせは、期限を延ばさない", () => {
    assert.equal(decide(starting(), { type: "heartbeat", run: 1, at: T }).accepted, false);
    assert.equal(decide(working(), { type: "heartbeat", run: 2, at: T }).accepted, false);
    assert.equal(decide(outside(), { type: "heartbeat", run: 1, at: T }).accepted, false);
  });

  it("外の番でない CI の失敗は、何もしない", () => {
    for (const s of [working(), fixWait(), state({ turn: "waiting", waitingSince: T })]) {
      assert.equal(decide(s, { type: "ci-failed", at: T }).accepted, false, s.turn);
    }
  });

  it("Pullfrog が通した（人が確かめない PR）: 外の番のまま、通った commit を覚えて CI を待つ（#51 から。前は期限を消した）", () => {
    const head = { pr: 30, sha: "a".repeat(40) };
    const r = decide(outside(), { type: "review-passed", humanCheck: false, head, at: T });
    assert.equal(r.state.turn, "outside");
    assert.equal(r.state.reviewSha, head.sha);
    assert.equal(r.state.passed, false, "CI がまだなので、Approve 待ちにしない");
    assert.equal(r.state.deadline, T + OUTSIDE_DEADLINE_MS, "期限は外の番のまま");
    assert.deepEqual(r.actions, []);
    const both = decide(r.state, { type: "ci-passed", head, at: T + MIN });
    assert.equal(both.state.passed, true, "両方が通ったら Approve 待ち");
    assert.equal(both.state.deadline, null, "Approve 待ちは期限を持たない（Issue #122）");
    assert.equal(
      decide(outside(), { type: "review-passed", humanCheck: false, at: T }).accepted,
      false,
      "commit の分からない知らせでは何もしない",
    );
  });

  it("前の決まりの直し待ち（古い行）のあいだに直されて Pullfrog が通した: 外の番に戻し、CI と合否を待ち直す", () => {
    const r = decide(fixWait(), { type: "review-passed", humanCheck: false, at: T });
    assert.equal(r.state.turn, "outside");
    assert.equal(r.state.passed, false);
    assert.equal(r.state.deadline, T + OUTSIDE_DEADLINE_MS);
  });

  it("直し待ちで P0・P1 がまた出た: 最初の期限のまま（延ばさない）", () => {
    assert.equal(decide(fixWait(), { type: "review-changes", at: T + 10 * MIN }).accepted, false);
  });

  it("人の番（期限なし）・待ちの番の Pullfrog の判定は、何もしない", () => {
    const stopped = state({ turn: "human" });
    const waiting = state({ turn: "waiting", waitingSince: T });
    for (const s of [stopped, waiting]) {
      assert.equal(decide(s, { type: "review-changes", at: T }).accepted, false, s.turn);
      assert.equal(
        decide(s, { type: "review-passed", humanCheck: true, at: T }).accepted,
        false,
        s.turn,
      );
    }
  });

  it("外の番で PR を Ready にし直しても、続いた期限切れの数は 0 に戻さない（起こし直しをくり返さない）", () => {
    const r = decide(outside({ expired: 1 }), { type: "pr-ready", at: T + 40 * MIN });
    assert.equal(r.state.expired, 1);
    assert.equal(r.state.deadline, T + 40 * MIN + OUTSIDE_DEADLINE_MS);
  });
});

describe("PR の出来事で外の番に移るのは、AI の番と外の番からだけ", () => {
  const prEvents = ["pr-opened", "pr-ready"] as const;

  for (const type of prEvents) {
    it(`待ちの番に ${type} が届いても、番を変えない（関門を通らずに枠を使わない）`, () => {
      const waiting = state({ turn: "waiting", waitingSince: T });
      const r = decide(waiting, { type, at: T + MIN });
      assert.equal(r.accepted, false);
      assert.deepEqual(r.state, waiting);
      assert.deepEqual(r.actions, []);
    });

    it(`人の番に遅れて ${type} が届いても、番を変えない（人が決める前に動かない）`, () => {
      const needsHuman = state({ turn: "human", run: 2, expired: 2 });
      const blocked = decide(working(), { type: "blocked", at: T }).state;
      const humanCheck = decide(outside(), {
        type: "review-passed",
        humanCheck: true,
        at: T,
      }).state;
      for (const s of [needsHuman, blocked, humanCheck]) {
        assert.equal(s.turn, "human");
        const r = decide(s, { type, at: T + 10 * MIN });
        assert.equal(r.accepted, false);
        assert.deepEqual(r.state, s);
        assert.deepEqual(r.actions, []);
      }
    });

    it(`直し待ちに ${type} が届いても、番も期限も変えず、期限が切れたら status:needs-human を写す`, () => {
      const r = decide(fixWait(), { type, at: T + 10 * MIN });
      assert.equal(r.accepted, false);
      assert.deepEqual(r.state, fixWait());
      const late = expire(r.state, T + FIX_DEADLINE_MS);
      assert.deepEqual(late.actions, [
        {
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
        },
      ]);
    });
  }

  it("枠が埋まっているときに、待ちの番の Issue に PR の出来事が届いても、上限を超えない", () => {
    const full = [
      state({ issue: 1, turn: "ai", run: 1, claimed: true, deadline: T + AI_DEADLINE_MS }),
      state({ issue: 2, turn: "ai", run: 1, claimed: true, deadline: T + AI_DEADLINE_MS }),
      state({ issue: 3, turn: "outside", run: 1, deadline: T + OUTSIDE_DEADLINE_MS }),
      state({ issue: 4, turn: "waiting", waitingSince: T }),
    ];
    assert.equal(openSlots(full), 0);
    for (const type of prEvents) {
      const after = full.map((s) => (s.issue === 4 ? decide(s, { type, at: T + MIN }).state : s));
      const busy = after.filter((s) => s.turn === "ai" || s.turn === "outside").length;
      assert.equal(busy, WIP_LIMIT, type);
      assert.equal(after[3]?.turn, "waiting", type);
    }
  });
});

describe("判定の性質", () => {
  it("同じ入力には同じ答えを返し、受け取った状態を書き換えない", () => {
    const s = starting();
    const copy = structuredClone(s);
    const event: TurnEvent = { type: "claim", run: 1, at: T };
    assert.deepEqual(decide(s, event), decide(s, event));
    assert.deepEqual(s, copy);
  });

  it("状態は素の値だけで、JSON にしても戻せる", () => {
    const r = decide(starting(), { type: "claim", run: 1, at: T });
    assert.deepEqual(JSON.parse(JSON.stringify(r.state)), r.state);
  });
});

describe("ラベルの写しの形（statusAction）", () => {
  it("status:* を 1 つにする（付ける 1 つのほかの status:* は、すべて外す）", () => {
    for (const label of STATUS_LABELS) {
      const a = statusAction(7, label);
      assert.equal(a.type, "label");
      if (a.type !== "label") continue;
      assert.deepEqual(a.add, [label]);
      assert.deepEqual([...a.add, ...a.remove].toSorted(), [...STATUS_LABELS].toSorted(), label);
    }
  });
});
