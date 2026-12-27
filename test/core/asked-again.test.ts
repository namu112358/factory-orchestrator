/**
 * 整えの回が付けた next:human の控え（plan_issues.handed_back）の進め方
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { askedAgain, handedNext } from "../../src/director/core/label-of.ts";
import { LABELS } from "../../src/flow/core/labels.ts";

const { human, refine } = LABELS;

describe("handedNext・askedAgain: 整えの回が付けた next:human か", () => {
  it("付け終えるまでは控えを残し、next:refine の無い姿で見たら alone にする", () => {
    assert.equal(handedNext("wrote", [], [human]), "wrote");
    assert.equal(handedNext("wrote", [human], []), "alone");
  });

  it("next:refine の外し残りは、頼み直しと読まない", () => {
    assert.equal(handedNext("wrote", [human, refine], []), "wrote");
    assert.equal(askedAgain("wrote", [human, refine]), false);
  });

  it("alone の後に next:refine が並んだら、頼み直し", () => {
    assert.equal(handedNext("alone", [human, refine], []), "alone");
    assert.equal(askedAgain("alone", [human, refine]), true);
    assert.equal(askedAgain("alone", [human]), false);
    assert.equal(askedAgain("alone", [refine]), false);
  });

  it("next:human が外れたら控えを消し、付け直しても戻さない", () => {
    assert.equal(handedNext("alone", [refine], []), null);
    assert.equal(handedNext(null, [human], []), null);
    assert.equal(askedAgain(null, [human, refine]), false);
  });
});
