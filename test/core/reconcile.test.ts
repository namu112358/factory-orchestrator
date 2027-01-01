import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { NET_LIMIT, parseIssues, unseenRows, withNet } from "../../src/reconcile/core/reconcile.ts";

describe("突き合わせ: GitHub の API の答えを読む", () => {
  it("開いている Issue: PR を捨て、ラベルの名前だけを読む", () => {
    const json = [
      { number: 1, title: "題", body: "本文", labels: [{ name: "next:implement" }, { x: 1 }] },
      { number: 2, labels: [], pull_request: { url: "u" } },
      { number: -1, labels: [] },
      "x",
      [3],
      { number: 4, labels: "next:implement" },
      { number: 5, labels: ["next:implement", null, { name: 1 }, { name: "" }] },
    ];
    assert.deepEqual(parseIssues(json), [
      { issue: 1, labels: ["next:implement"] },
      { issue: 4, labels: [] },
      { issue: 5, labels: [""] },
    ]);
    assert.deepEqual(parseIssues({ message: "Not Found" }), []);
  });
});

describe("突き合わせ: 一覧のページをまとめる", () => {
  it("まだ見ていない番号の行だけを返す。番号を読めない行は捨てる", () => {
    const seen = new Set<number>();
    const pull = { number: 2, pull_request: {} };
    assert.deepEqual(unseenRows([{ number: 1 }, pull, "x", { number: -1 }], seen), [
      { number: 1 },
      pull,
    ]);
    assert.deepEqual(unseenRows([{ number: 2 }, { number: 3 }, { number: 3 }], seen), [
      { number: 3 },
    ]);
    assert.deepEqual(unseenRows([{ number: 1 }], seen), []);
  });
});

describe("突き合わせの網を足す（withNet。Issue #202）", () => {
  it("ラベルで拾った Issue の後ろに、網の Issue を順に足す。重なりと 1 未満の番号は捨てる", () => {
    assert.deepEqual(withNet([3, 1, 3], [2, 1, 0, -4, 5, 2]), {
      issues: [3, 1, 2, 5],
      added: 2,
      deferred: 0,
    });
  });

  it("網から足すのは上限まで。超えた分を数える（ラベルで拾った Issue は切らない）", () => {
    assert.deepEqual(withNet([1, 2, 3], [4, 5, 6, 2, 7], 2), {
      issues: [1, 2, 3, 4, 5],
      added: 2,
      deferred: 2,
    });
    assert.deepEqual(withNet([1], [2], 0), { issues: [1], added: 0, deferred: 1 });
  });

  it("既定の上限は NET_LIMIT", () => {
    const net = Array.from({ length: NET_LIMIT + 3 }, (_, i) => i + 1);
    const r = withNet([], net);
    assert.equal(r.added, NET_LIMIT);
    assert.equal(r.deferred, 3);
    assert.deepEqual(r.issues, net.slice(0, NET_LIMIT));
  });
});
