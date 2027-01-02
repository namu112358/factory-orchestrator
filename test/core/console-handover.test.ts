import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseHandoverChange, savedHandover } from "../../src/console/core/handover.ts";

describe("ハンドオーバーモードの切り替え（console/core/handover）", () => {
  it("on と off だけを受け、知らない値と、足りない・形の違う項目は受けない", () => {
    const asked = { repository: "acme/app", mode: "off", shown: "on" };
    assert.deepEqual(parseHandoverChange(asked), asked);
    const wrongs = [{ ...asked, mode: "observe" }, { ...asked, shown: null }, { mode: "on" }, null];
    for (const wrong of wrongs)
      assert.equal(parseHandoverChange(wrong), null, JSON.stringify(wrong));
  });

  it("台帳の off だけを切と読み、選んでいない・知らない値・壊れた設定は入と読む", () => {
    const unchosen = { mode: "on", chosen: null, malformed: false };
    const cases = {
      "{}": unchosen,
      '{"HANDOVER_MODE":"on"}': { mode: "on", chosen: "on", malformed: false },
      '{"HANDOVER_MODE":"off"}': { mode: "off", chosen: "off", malformed: false },
      '{"HANDOVER_MODE":"OFF"}': unchosen,
      '{"HANDOVER_MODE":false}': unchosen,
      "[]": { ...unchosen, malformed: true },
    };
    for (const [settings, expected] of Object.entries(cases))
      assert.deepEqual(savedHandover(settings), expected, settings);
  });
});
