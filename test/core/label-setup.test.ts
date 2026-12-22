/**
 * 足したリポジトリに作るラベルの決め方（src/dispatch/core/label-setup.ts）と、その頼みの形
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { missingLabels } from "../../src/dispatch/core/label-setup.ts";
import { isLabelSetupRequest, labelSetupRequest } from "../../src/repository/core/installation.ts";

const spec = (name: string) => ({ name, color: "ffffff", description: "" });

describe("missingLabels", () => {
  it("無いラベルだけを返す（名前の大文字と小文字は分けない）", () => {
    const specs = [spec("next:implement"), spec("state:working"), spec("risk:minor")];
    assert.deepEqual(missingLabels(specs, ["Next:Implement", "bug"]), [
      spec("state:working"),
      spec("risk:minor"),
    ]);
    assert.deepEqual(missingLabels(specs, []), specs);
  });
});

describe("ラベルを作る頼み", () => {
  it("作った頼みを見分け、ほかの依頼とは混ぜない", () => {
    assert.equal(isLabelSetupRequest(labelSetupRequest("owner/two")), true);
    assert.equal(isLabelSetupRequest({ kind: "status", issue: 1, name: "x" }), false);
    assert.equal(isLabelSetupRequest({ kind: "label-setup" }), false);
  });
});
