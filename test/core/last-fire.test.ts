/**
 * 起動したのに仕事を取らなかった口の判定（src/console/core/last-fire.ts）
 */
import assert from "node:assert/strict";
import { it } from "node:test";

import { claimArrived } from "../../src/console/core/last-fire.ts";
import { START_DEADLINE_MS } from "../../src/flow/core/rules.ts";

const AT = 1_800_000_000_000;
const LATE = AT + START_DEADLINE_MS + 1;

it("起動が成功して、期限を過ぎても /claim が無いときだけ、届かなかったとする", () => {
  const arrived = (result: string | null, found: boolean, now: number) =>
    claimArrived({ result, called_at: AT }, found, now);
  assert.equal(arrived("fired", false, LATE), false);
  assert.equal(arrived("fired", false, LATE - 1), null, "期限ちょうど");
  assert.equal(arrived("fired", true, LATE), true);
  assert.equal(arrived("fired", true, AT), true, "期限の前に届いた");
  for (const result of [null, "error", "rate-limited", "fatal", "dropped-shadow"]) {
    assert.equal(arrived(result, false, LATE), null, String(result));
  }
});
