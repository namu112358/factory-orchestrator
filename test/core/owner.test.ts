import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { combineOwner, parseOwnerInput } from "../../src/dispatch/core/owner.ts";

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

describe("combineOwner（名乗りうる ID ごとの答えをまとめる）", () => {
  it("current が 1 つでもあれば current、次に stale、ほかは unknown", () => {
    assert.equal(combineOwner(["unknown", "current"]), "current");
    assert.equal(combineOwner(["stale", "current"]), "current");
    assert.equal(combineOwner(["unknown", "stale"]), "stale");
    assert.equal(combineOwner(["unknown", "unknown"]), "unknown");
    assert.equal(combineOwner([]), "unknown");
  });
});
