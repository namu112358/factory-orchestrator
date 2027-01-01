import assert from "node:assert/strict";
import { it } from "node:test";

import { parseD1Size } from "../../src/d1/core/d1-size.ts";

it("応答の大きさは、数でない・大きさになり得ない値なら null", () => {
  assert.equal(parseD1Size(4096), 4096);
  for (const value of [undefined, null, "4096", Number.NaN, 0, -1, 1.5]) {
    assert.equal(parseD1Size(value), null, String(value));
  }
});
