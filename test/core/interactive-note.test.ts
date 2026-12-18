import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isCommentRequest } from "../../src/dispatch/core/dispatch.ts";
import { interactiveNote, MAX_NOTE_LENGTH } from "../../src/flow/core/interactive-note.ts";

describe("interactiveNote（refined-interactive の決まった文。Issue #332）", () => {
  it("人が進める形になったこと・implement:interactive の意味・自動に回すラベルを書く", () => {
    const text = interactiveNote(3);
    assert.match(text, /人と対話するセッション/u);
    assert.match(text, /implement:interactive/u);
    assert.match(text, /implement:auto/u);
    assert.match(text, /run=3/u);
    assert.ok(text.length < MAX_NOTE_LENGTH);
  });

  it("コメントを書く頼みの形を確かめる", () => {
    const ok = { kind: "comment", issue: 7, run: 1, body: interactiveNote(1) };
    assert.equal(isCommentRequest(ok), true);
    assert.equal(isCommentRequest({ ...ok, body: "" }), false);
    assert.equal(isCommentRequest({ ...ok, run: 0 }), false);
    assert.equal(isCommentRequest({ ...ok, kind: "status" }), false);
    assert.equal(isCommentRequest({ ...ok, body: "x".repeat(MAX_NOTE_LENGTH + 1) }), false);
  });
});
