/**
 * 整えの回の終わりに自動で 1 度だけ付けるラベル（進め方）と、その控えの読み書き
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

describe("refinedLabels: 整えの回の終わり方から、自動で 1 度だけ付けるラベル", () => {
  it("refined: next:implement", () => {
    assert.deepEqual(refinedLabels("refined"), [LABELS.implement]);
  });

  it("refined-interactive: next:human", () => {
    assert.deepEqual(refinedLabels("refined-interactive"), [LABELS.human]);
  });

  it("researched: next:human", () => {
    assert.deepEqual(refinedLabels("researched"), [LABELS.human]);
  });

  it("ほかの終わり方は書かない", () => {
    for (const outcome of ["blocked", "failed", "pr-created"] as const) {
      assert.deepEqual(refinedLabels(outcome), [], outcome);
    }
  });
});

describe("控え（plan_issues.mode_add）の読み書き", () => {
  it("書いた形をそのまま読める", () => {
    const labels = [LABELS.implement];
    assert.deepEqual(parseAdding(encodeAdding(labels)), labels);
  });

  it("前の名前の控え（implement:auto・implement:interactive）は新しい名前で読み、status:ready は捨てる", () => {
    assert.deepEqual(parseAdding("status:ready,implement:auto"), [LABELS.implement]);
    assert.deepEqual(parseAdding("status:ready,implement:interactive"), [LABELS.human]);
    assert.deepEqual(parseAdding("status:ready"), []);
  });

  it("空・null は書くものなし。書くものが無ければ null で書く", () => {
    assert.deepEqual(parseAdding(null), []);
    assert.deepEqual(parseAdding(""), []);
    assert.equal(encodeAdding([]), null);
  });

  it("書けるラベルでない名前と、重なりは捨てる", () => {
    assert.deepEqual(
      parseAdding(
        `${LABELS.help},${LABELS.human}, ${LABELS.human},${LABELS.refine},${LABELS.working}`,
      ),
      [LABELS.human],
    );
  });
});

describe("addingLeft・addingNow: まだ書くもの", () => {
  const adding = [LABELS.implement];

  it("今の姿にあるもの・書き終えたものを除く", () => {
    assert.deepEqual(addingLeft(adding, ["bug"]), adding);
    assert.deepEqual(addingLeft(adding, [LABELS.implement]), []);
  });

  it("Issue が閉じた（done）なら書かない", () => {
    assert.deepEqual(addingNow("done", adding, []), []);
  });

  it("ほかの状態は、今の姿に無いものを書く", () => {
    assert.deepEqual(addingNow("implement-wait", adding, [LABELS.implement]), []);
    assert.deepEqual(addingNow("human-driven", adding, []), adding);
  });
});
