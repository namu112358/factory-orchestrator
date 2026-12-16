import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseIssues } from "../../src/core/reconcile.ts";

describe("突き合わせ: GitHub の API の答えを読む", () => {
  it("開いている Issue: PR を捨て、ラベルの名前だけを読む", () => {
    const json = [
      { number: 1, title: "題", body: "本文", labels: [{ name: "status:ready" }, { x: 1 }] },
      { number: 2, labels: [], pull_request: { url: "u" } },
      { number: -1, labels: [] },
      "x",
    ];
    assert.deepEqual(parseIssues(json), [{ issue: 1, labels: ["status:ready"] }]);
    assert.deepEqual(parseIssues({ message: "Not Found" }), []);
  });
});
