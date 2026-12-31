import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseLocalCiChange, savedLocalCi } from "../../src/console/core/local-ci.ts";

describe("手元の検査の切り替え（console/core/local-ci）", () => {
  it("off と observe だけを受け、on と、足りない・形の違う項目は受けない", () => {
    const asked = { repository: "acme/app", mode: "observe", shown: "off" };
    assert.deepEqual(parseLocalCiChange(asked), asked);
    for (const wrong of [
      { ...asked, mode: "on" },
      { ...asked, shown: null },
      { repository: "acme/app", mode: "off" },
      null,
    ]) {
      assert.equal(parseLocalCiChange(wrong), null, JSON.stringify(wrong));
    }
  });

  for (const [settings, expected] of [
    ["{}", { mode: "off", chosen: null, malformed: false }],
    ['{"LOCAL_CI_MODE":"off"}', { mode: "off", chosen: "off", malformed: false }],
    ['{"LOCAL_CI_MODE":"observe"}', { mode: "observe", chosen: "observe", malformed: false }],
    ['{"LOCAL_CI_MODE":"on"}', { mode: "off", chosen: null, malformed: false }],
    ["[]", { mode: "off", chosen: null, malformed: true }],
  ] as const) {
    it(`台帳の設定 ${settings} の読み方`, () => {
      assert.deepEqual(savedLocalCi(settings), expected);
    });
  }
});
