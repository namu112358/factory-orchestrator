import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { pairModeStep, parsePairModeChange } from "../../src/console/core/pair-mode.ts";

describe("2 体で実装するモードの切り替え（console/core/pair-mode）", () => {
  it("on と off だけを受け、知らない値と、足りない項目は受けない", () => {
    const asked = { mode: "on", shown: "off" };
    assert.deepEqual(parsePairModeChange(asked), asked);
    for (const wrong of [
      { ...asked, mode: "auto" },
      { ...asked, mode: true },
      { ...asked, shown: "auto" },
      { mode: "on" },
      { shown: "off" },
      [],
      null,
    ]) {
      assert.equal(parsePairModeChange(wrong), null, JSON.stringify(wrong));
    }
  });

  for (const [now, mode, shown, expected] of [
    ["off", "on", "off", "write"],
    ["off", "on", "on", "stale"],
    ["on", "on", "on", "same"],
    ["on", "on", "off", "same"],
    ["on", "off", "on", "write"],
    ["on", "off", "off", "write"],
    ["off", "off", "off", "same"],
    ["off", "off", "on", "same"],
  ] as const) {
    it(`今が ${now}、画面が ${shown} のとき、${mode} を頼むと ${expected}`, () => {
      assert.equal(pairModeStep(now, { mode, shown }), expected);
    });
  }
});
