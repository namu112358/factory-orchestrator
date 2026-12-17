/**
 * キューの名前から受け手を決める（Issue #135）。リポジトリごとに名前の頭を変えて配っても、終わりで見分ける。値はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { queueKind } from "../../src/core/queues.ts";

describe("queueKind", () => {
  it("今の名前（1 つめのリポジトリ）を見分ける", () => {
    assert.equal(queueKind("routines-metrics-fire"), "fire");
    assert.equal(queueKind("routines-metrics-github-sync"), "github-sync");
    assert.equal(queueKind("routines-metrics-slack"), "slack");
    assert.equal(queueKind("routines-metrics-axiom"), "axiom");
  });

  it("別のリポジトリの頭を付けた名前も、終わりで見分ける", () => {
    assert.equal(queueKind("routines-metrics-second-fire"), "fire");
    assert.equal(queueKind("routines-metrics-second-github-sync"), "github-sync");
    assert.equal(queueKind("routines-metrics-second-slack"), "slack");
    assert.equal(queueKind("routines-metrics-second-axiom"), "axiom");
  });

  it("終わりが合わない名前・終わりだけの名前は知らないキュー", () => {
    assert.equal(queueKind("routines-metrics-other"), null);
    assert.equal(queueKind("fire"), null);
    assert.equal(queueKind("-fire"), null);
    assert.equal(queueKind("-axiom"), null);
    assert.equal(queueKind("routines-metrics-fire-dlq"), null);
  });
});
