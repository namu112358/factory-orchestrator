import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { gatesOf } from "../../scripts/debt-gate.ts";

describe("負債の検査の選び方", () => {
  it("名前が無ければ全部、あればその 1 つ", () => {
    const all = gatesOf(undefined);
    assert.equal(all.length, 2);
    assert.deepEqual([...gatesOf("fallow"), ...gatesOf("qlty")], all);
  });

  it("知らない名前を、黙って通さない", () => {
    assert.throws(() => gatesOf("falow"), /知らない検査/u);
  });
});
