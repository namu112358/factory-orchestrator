import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { readState, toStored, TURN_OF, type StoredState } from "../../src/core/phase.ts";
import { initialState } from "../../src/core/turn.ts";

const T = Date.UTC(2026, 11, 16, 1, 0, 0);

/** 前の形（Issue #126 より前）の台帳の行。phase・hold の列が無い */
const legacy = (o: Partial<StoredState> = {}): StoredState => ({
  issue: 7,
  turn: "human",
  deadline: null,
  expired: 0,
  stalled: 0,
  run: 0,
  waitingSince: null,
  work: "implement",
  fixes: 0,
  ciSha: null,
  reviewSha: null,
  claimed: false,
  passed: false,
  expiredHuman: false,
  ...o,
});

describe("前の形の台帳の行を、名前のある状態に読み替える（Issue #126）", () => {
  const cases: [string, Partial<StoredState>, string, string | undefined][] = [
    ["待ちの番", { turn: "waiting", waitingSince: T }, "waiting", undefined],
    ["AI の番・回を取っていない", { turn: "ai", run: 1, deadline: T }, "starting", undefined],
    [
      "AI の番・回を取った",
      { turn: "ai", run: 1, claimed: true, deadline: T },
      "working",
      undefined,
    ],
    ["外の番", { turn: "outside", run: 1, deadline: T }, "reviewing", undefined],
    ["外の番・Approve 待ちの印", { turn: "outside", run: 1, passed: true }, "approval", undefined],
    ["人の番・期限切れの印", { turn: "human", run: 2, expiredHuman: true }, "human", "expired"],
    ["人の番・一度も着手していない", { turn: "human" }, "human", "signal"],
    ["人の番・着手した後（出口が分からない）", { turn: "human", run: 3 }, "human", "legacy"],
    ["人の番・前の決まりの直し待ち", { turn: "human", run: 1, deadline: T }, "human", "legacy"],
    ["終わりの番", { turn: "done", run: 4 }, "done", undefined],
  ];
  for (const [name, row, phase, hold] of cases) {
    it(`${name} → ${phase}${hold ? `（${hold}）` : ""}`, () => {
      const s = readState(legacy(row));
      assert.equal(s.phase, phase);
      assert.equal(s.turn, row.turn, "番は変わらない");
      assert.equal(s.phase === "human" ? s.hold : undefined, hold);
      assert.equal(s.run, row.run ?? 0, "印でない値はそのまま");
      assert.equal(s.deadline, row.deadline ?? null);
    });
  }

  it("前の形の印は、名前から決めて同じ値で書き直す（前の版の Worker に戻しても読める）", () => {
    for (const [, row] of cases) {
      const stored = toStored(readState(legacy(row)));
      assert.equal(stored.claimed, row.claimed ?? false);
      assert.equal(stored.passed, row.passed ?? false);
      assert.equal(stored.expiredHuman, row.expiredHuman ?? false);
    }
  });

  it("今の形の行は、名前と理由をそのまま読む（印より名前を先に読む）", () => {
    const s = readState({
      ...legacy({ turn: "human", run: 2 }),
      phase: "human",
      hold: "fix-limit",
    });
    assert.equal(s.phase === "human" && s.hold, "fix-limit");
    const back = readState(toStored(s));
    assert.deepEqual(back, s, "書いて読み直しても同じ");
  });

  it("名前が番か印と合わない行（前の版の Worker が番と印だけを書き直した）は、印から読み直し、古い理由を使わない", () => {
    const tookClaim = {
      ...legacy({ turn: "ai", run: 2, claimed: true }),
      phase: "human",
      hold: "fix-limit",
    };
    assert.equal(readState(tookClaim).phase, "working");
    const claimed = { ...legacy({ turn: "ai", run: 2, claimed: false }), phase: "working" };
    assert.equal(readState(claimed).phase, "starting");
    const left = { ...legacy({ turn: "outside", run: 2, passed: false }), phase: "approval" };
    assert.equal(readState(left).phase, "reviewing");
    const tookOver = {
      ...legacy({ turn: "human", run: 2, expiredHuman: false }),
      phase: "human",
      hold: "expired",
    };
    const s = readState(tookOver);
    assert.equal(s.phase === "human" && s.hold, "legacy", "古い expired を使い回さない");
  });

  it("知らない名前・理由の行は、前の形の行として読む", () => {
    const s = readState({ ...legacy({ turn: "ai", run: 1, claimed: true }), phase: "flying" });
    assert.equal(s.phase, "working");
    const h = readState({ ...legacy({ turn: "human", run: 1 }), phase: "human", hold: "???" });
    assert.equal(h.phase === "human" && h.hold, "legacy");
  });

  it("名前のある状態ごとの番は、記録の番の値の中にある", () => {
    for (const turn of Object.values(TURN_OF)) {
      assert.ok(["ai", "outside", "human", "waiting", "done"].includes(turn));
    }
    assert.deepEqual(readState(toStored(initialState(7))), initialState(7));
  });
});
