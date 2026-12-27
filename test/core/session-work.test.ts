import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseSessionWork } from "../../src/dispatch/core/session-work.ts";

describe("セッションの作業（POST /work）", () => {
  const work = { session_id: "s-1", kind: "fix", title: "直す" };

  it("種類と短い題だけを受ける", () => {
    assert.deepEqual(parseSessionWork({ ...work, title: " 直す " }), work);
    const bad = [
      { kind: "other" },
      { kind: "toString" },
      { title: "" },
      { title: "あ".repeat(101) },
      { title: "1 行め\n2 行め" },
      { session_id: "" },
      { transcript: "会話" },
      { pr: 0 },
      { pr: "7" },
    ];
    assert.deepEqual(parseSessionWork({ ...work, pr: 7 }), { ...work, pr: 7 });
    for (const over of bad) assert.equal(parseSessionWork({ ...work, ...over }), null);
  });
});
