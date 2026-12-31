import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parsePortOrderChange, portOrderOf } from "../../src/console/core/port-order.ts";

describe("起動用 API の使い方の設定（src/console/core/port-order.ts）", () => {
  it("台帳 → 環境の値の順に決め、台帳の知らない値は first、どちらも分からなければ null", () => {
    const orderOf = (settings: object, base: Parameters<typeof portOrderOf>[1]) =>
      portOrderOf(JSON.stringify(settings), base).order;
    assert.equal(orderOf({ FIRE_PORT_ORDER: "rotate" }, "most-room"), "rotate");
    assert.equal(orderOf({ FIRE_PORT_ORDER: "random" }, "most-room"), "first");
    assert.equal(orderOf({}, "most-room"), "most-room");
    assert.equal(orderOf({}, null), null);
    assert.equal(portOrderOf("[]", "first").malformed, true);
  });

  it("選べるのは first と rotate だけ。画面の値は、今の値としてありうるものを受ける", () => {
    const base = { repository: "acme/app", order: "rotate", shown: "most-room" };
    assert.deepEqual(parsePortOrderChange(base), base);
    assert.notEqual(parsePortOrderChange({ ...base, shown: null }), null);
    assert.equal(parsePortOrderChange({ ...base, order: "most-room" }), null);
    assert.equal(parsePortOrderChange({ ...base, shown: undefined }), null);
  });
});
