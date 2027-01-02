/**
 * 整えの回が付けた next:human の控え（plan_issues.handed_back）の進め方
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { askedAgain, handedNext } from "../../src/director/core/label-of.ts";
import { LABELS } from "../../src/flow/core/labels.ts";

const { human, refine, research } = LABELS;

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

describe("handedNext・askedAgain: next:research は、next:refine と別に見る", () => {
  it("整えの回の後なら、途中から付いていた next:research も頼みと読む", () => {
    assert.equal(askedAgain("wrote", [human, research]), true);
    assert.equal(askedAgain("wrote", [human, refine, research]), true);
  });

  it("調査の回の後に残っている合図は、どちらも外し残りかもしれないので、頼みと読まない", () => {
    for (const left of [[refine], [research], [refine, research]])
      assert.equal(askedAgain("researched", [human, ...left]), false);
    assert.equal(handedNext("researched", [human, refine, research], []), "researched");
  });

  it("無い姿を見た合図だけを、後から付いたら頼みと読む", () => {
    const noResearch = handedNext("researched", [human, refine], []);
    assert.equal(askedAgain(noResearch, [human, refine]), false);
    assert.equal(askedAgain(noResearch, [human, refine, research]), true);
    const noRefine = handedNext("researched", [human, research], []);
    assert.equal(askedAgain(noRefine, [human, research]), false);
    assert.equal(askedAgain(noRefine, [human, refine, research]), true);
    assert.equal(handedNext(noRefine, [human, research], []), noRefine);
    assert.equal(handedNext(noRefine, [human], []), "alone");
    assert.equal(askedAgain("alone", [human, research]), true);
  });
});
