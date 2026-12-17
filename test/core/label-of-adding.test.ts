/**
 * 整えの回の終わりに係が 1 度だけ書くラベル（status:ready と進め方）と、その控えの読み書き
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  addingLeft,
  addingNow,
  encodeAdding,
  parseAdding,
  refinedLabels,
} from "../../src/director/core/label-of.ts";
import { LABELS } from "../../src/flow/core/labels.ts";

describe("refinedLabels: 整えの回の終わり方から、係が 1 度だけ書くラベル", () => {
  it("refined: status:ready と implement:auto", () => {
    assert.deepEqual(refinedLabels("refined"), [LABELS.ready, LABELS.auto]);
  });

  it("refined-interactive: status:ready と implement:interactive", () => {
    assert.deepEqual(refinedLabels("refined-interactive"), [LABELS.ready, LABELS.interactive]);
  });

  it("ほかの終わり方は書かない", () => {
    for (const outcome of ["blocked", "failed", "pr-created"] as const) {
      assert.deepEqual(refinedLabels(outcome), [], outcome);
    }
  });
});

describe("控え（plan_issues.mode_add）の読み書き", () => {
  it("書いた形をそのまま読める", () => {
    const labels = [LABELS.ready, LABELS.auto];
    assert.deepEqual(parseAdding(encodeAdding(labels)), labels);
  });

  it("前の版が書いた 1 つだけの値（implement:auto）も読める", () => {
    assert.deepEqual(parseAdding(LABELS.auto), [LABELS.auto]);
  });

  it("空・null は書くものなし。書くものが無ければ null で書く", () => {
    assert.deepEqual(parseAdding(null), []);
    assert.deepEqual(parseAdding(""), []);
    assert.equal(encodeAdding([]), null);
  });

  it("書けるラベルでない名前と、重なりは捨てる", () => {
    assert.deepEqual(
      parseAdding(`${LABELS.ready}, needs:help,${LABELS.ready},refine,${LABELS.interactive}`),
      [LABELS.ready, LABELS.interactive],
    );
  });
});

describe("addingLeft・addingNow: まだ書くもの", () => {
  const adding = [LABELS.ready, LABELS.auto];

  it("今の姿にあるもの・書き終えたものを除く", () => {
    assert.deepEqual(addingLeft(adding, [LABELS.auto, "bug"]), [LABELS.ready]);
    assert.deepEqual(addingLeft(adding, [LABELS.ready, LABELS.auto]), []);
  });

  it("Issue が閉じた（done）なら書かない", () => {
    assert.deepEqual(addingNow("done", adding, []), []);
  });

  it("ほかの状態は、今の姿に無いものを書く", () => {
    assert.deepEqual(addingNow("implement-wait", adding, [LABELS.auto]), [LABELS.ready]);
    assert.deepEqual(addingNow("human-driven", adding, []), adding);
  });
});
