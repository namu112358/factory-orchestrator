import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isCommentRequest } from "../../src/dispatch/core/dispatch.ts";
import { answerAuthors } from "../../src/dispatch/core/research-answer.ts";
import {
  interactiveNote,
  MAX_NOTE_LENGTH,
  researchedNote,
} from "../../src/flow/core/interactive-note.ts";

describe("researchedNote（researched の決まった文）", () => {
  it("次の進め方をすべて書き、印は答えと数えられない", () => {
    const text = researchedNote(3);
    for (const told of [
      "next:human",
      "next:implement",
      "next:refine",
      "next:research",
      "type:spike",
      "返信",
      "閉じ",
    ])
      assert.ok(text.includes(told), told);
    assert.match(text, /run=3 /u);
    assert.ok(text.length < MAX_NOTE_LENGTH);
    assert.deepEqual(answerAuthors([{ body: text, user: { login: "a" } }], 3), []);
  });
});

describe("interactiveNote（refined-interactive の決まった文。Issue #332）", () => {
  it("人が進める形になったこと・next:human の意味・自動に回すラベルを書く", () => {
    const text = interactiveNote(3);
    assert.match(text, /人と対話するセッション/u);
    assert.match(text, /next:human/u);
    assert.match(text, /next:implement/u);
    assert.match(text, /run=3/u);
    assert.ok(text.length < MAX_NOTE_LENGTH);
  });

  it("コメントを書く頼みの形を確かめる", () => {
    const ok = { kind: "comment", issue: 7, run: 1, body: interactiveNote(1) };
    assert.equal(isCommentRequest(ok), true);
    assert.equal(isCommentRequest({ ...ok, body: "" }), false);
    assert.equal(isCommentRequest({ ...ok, run: 0 }), false);
    assert.equal(isCommentRequest({ ...ok, kind: "ready" }), false);
    assert.equal(isCommentRequest({ ...ok, body: "x".repeat(MAX_NOTE_LENGTH + 1) }), false);
  });
});
