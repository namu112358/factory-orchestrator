import assert from "node:assert/strict";
import { it } from "node:test";

import { autoStageOf } from "../../src/flow/core/auto-stage.ts";

it("広いのは、人が見る PR の少ない 2 つの段で、1 日の上限もあるときだけ", () => {
  for (const scope of ["high-risk", "irreversible"] as const)
    for (const perDay of ["1", "20"]) assert.equal(autoStageOf(scope, perDay), "wide");
  for (const scope of ["all", "behavior", undefined] as const)
    assert.equal(autoStageOf(scope, "20"), "standard", String(scope));
});

it("上限が 1 以上の整数でなければ標準", () => {
  for (const perDay of [undefined, "", "0", "-1", "1.5", "1e3", "x", "5 ", "9".repeat(20), 5])
    assert.equal(autoStageOf("irreversible", perDay), "standard", JSON.stringify(perDay));
});
