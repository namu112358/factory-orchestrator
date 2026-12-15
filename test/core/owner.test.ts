import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { combineOwner, ownerOf, parseOwnerInput, type OwnerClaim } from "../../src/core/owner.ts";
import { initialState } from "../../src/core/turn.ts";
import type { IssueState } from "../../src/core/types.ts";

const state = (o: Partial<IssueState> = {}): IssueState => ({ ...initialState(7), ...o });
const claim = (o: Partial<OwnerClaim> = {}): OwnerClaim => ({
  issue: 7,
  run: 2,
  job: "implement",
  outcome: null,
  ...o,
});

describe("/owner の本文の確かめ", () => {
  it("session_id は要る。env_session_id は任意で、同じなら 1 つにまとめる", () => {
    assert.deepEqual(parseOwnerInput({ session_id: "s-1" }), { sessionIds: ["s-1"] });
    assert.deepEqual(parseOwnerInput({ session_id: "s-1", env_session_id: "s-1" }), {
      sessionIds: ["s-1"],
    });
    assert.deepEqual(parseOwnerInput({ session_id: "s-1", env_session_id: "e:2" }), {
      sessionIds: ["s-1", "e:2"],
    });
  });

  it("形が合わなければ null（/claim の session_id と同じ形）", () => {
    for (const bad of [
      null,
      [],
      "s-1",
      {},
      { session_id: "" },
      { session_id: "a b" },
      { session_id: "x".repeat(201) },
      { session_id: 7 },
      { session_id: "s-1", env_session_id: "" },
      { session_id: "s-1", env_session_id: 7 },
    ]) {
      assert.equal(parseOwnerInput(bad), null, JSON.stringify(bad));
    }
  });
});

describe("ownerOf（セッションが取った回と、Issue の今の状態から決める）", () => {
  it("回を取ったことが無ければ unknown", () => {
    assert.equal(ownerOf(null, null), "unknown");
    assert.equal(ownerOf(null, state({ turn: "ai", run: 2, claimed: true })), "unknown");
  });

  it("AI の番で、その回を取ったまま（終わりをまだ受けていない）なら current", () => {
    assert.equal(ownerOf(claim(), state({ turn: "ai", run: 2, claimed: true })), "current");
  });

  it("PR を作って外の番に移っても、/done の前なら current（後の push・PR の書き直しを断らない）", () => {
    assert.equal(ownerOf(claim(), state({ turn: "outside", run: 2 })), "current");
    assert.equal(
      ownerOf(claim({ job: "rereview" }), state({ turn: "outside", run: 2 })),
      "current",
    );
  });

  it("出し直して回が進んだら stale（新しい回がまだ取られていなくても）", () => {
    assert.equal(ownerOf(claim(), state({ turn: "ai", run: 3, claimed: false })), "stale");
    assert.equal(ownerOf(claim(), state({ turn: "ai", run: 3, claimed: true })), "stale");
    assert.equal(ownerOf(claim(), state({ turn: "outside", run: 3 })), "stale");
  });

  it("終わりを受けた後は stale（回が同じでも）", () => {
    for (const outcome of ["pr-created", "refined", "fixed", "blocked", "failed"]) {
      assert.equal(
        ownerOf(claim({ outcome }), state({ turn: "outside", run: 2 })),
        "stale",
        outcome,
      );
    }
  });

  it("人の番・待ち・終わりの番に戻ったら stale。Issue が無くなっていても stale", () => {
    for (const turn of ["human", "waiting", "done"] as const) {
      assert.equal(ownerOf(claim(), state({ turn, run: 2 })), "stale", turn);
    }
    assert.equal(ownerOf(claim(), state({ turn: "ai", run: 2, claimed: false })), "stale");
    assert.equal(ownerOf(claim(), null), "stale");
  });
});

describe("combineOwner（名乗りうる ID ごとの答えをまとめる）", () => {
  it("current が 1 つでもあれば current、次に stale、ほかは unknown", () => {
    assert.equal(combineOwner(["unknown", "current"]), "current");
    assert.equal(combineOwner(["stale", "current"]), "current");
    assert.equal(combineOwner(["unknown", "stale"]), "stale");
    assert.equal(combineOwner(["unknown", "unknown"]), "unknown");
    assert.equal(combineOwner([]), "unknown");
  });
});
