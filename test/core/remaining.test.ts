/**
 * 分けた PR の残りの形と、Issue の本文との突き合わせ（src/flow/core/remaining.ts）
 */
import assert from "node:assert/strict";
import { it } from "node:test";

import * as scope from "../../src/flow/core/remaining.ts";
import { readMarkdown } from "../../src/slack/core/fences.ts";

const { parseRemaining, reduced } = scope;
const inCriteria = (a: string, b: scope.Remaining) => scope.inCriteria(readMarkdown(a), b);
const sameScope = (a: string, b: string) => scope.sameScope(readMarkdown(a), readMarkdown(b));
const sent = { criteria: ["A が動く"], next: "A を作る", files: ["src/a.ts"], human: false };
const left = (...criteria: string[]) => ({ ...sent, criteria });

const BODY =
  "## 目的\n\n速くする。\n\n## 受入条件\n\n- [ ] A が動く\n- [x] B が動く\n\n## しないこと\n\n- C";

it("決まった形の残りを読み、前後の空白を落とす。files は空でも読む", () => {
  assert.deepEqual(parseRemaining({ ...sent, next: " A を作る\n" }), sent);
  assert.deepEqual(parseRemaining({ ...sent, files: [] }), { ...sent, files: [] });
});

it("残りの形が合わなければ null", () => {
  for (const input of [undefined, null, "A", [sent]]) assert.equal(parseRemaining(input), null);
  const lists = { criteria: [[], [" "], "A が動く"], files: [[""], [1], undefined] };
  const values = { next: [""], human: ["false", undefined] };
  for (const [name, wrong] of Object.entries({ ...lists, ...values })) {
    for (const value of wrong) assert.equal(parseRemaining({ ...sent, [name]: value }), null);
  }
});

it("inCriteria: チェックと箇条書きの印を除いて、文字どおりに比べる", () => {
  assert.equal(inCriteria(BODY, left("A が動く", "- [ ] B が動く")), true);
  assert.equal(inCriteria(BODY.replaceAll("\n", "\r\n"), left("A が動く")), true);
  for (const other of ["A が動くこと", "A", "C", "速くする。", "- [ ]"]) {
    assert.equal(inCriteria(BODY, left("A が動く", other)), false, other);
  }
});

it("inCriteria: 見出しが無い本文・隠しコメント・後ろに残した前の版の受入条件には当たらない", () => {
  assert.equal(inCriteria("A が動く", left("A が動く")), false);
  assert.equal(inCriteria(BODY.replace("- [x]", "<!--\n-"), left("B が動く")), false);
  assert.equal(inCriteria(BODY.replace("- [x] B", "<!--\n- B\n-->"), left("B")), false);
  assert.equal(inCriteria(`${BODY}\n## 受入条件\n- 前`, left("前")), false);
  assert.equal(inCriteria("## 受入条件\n- A\n### 受入条件\n- 前", left("前")), false);
  assert.equal(inCriteria("## 受入条件\n<!-- 書く -->\n### 受入条件\n- 前", left("前")), false);
});

it("inCriteria: 節は、次の見出しまで。囲みの中の `#` では切れない", () => {
  for (const [inner, next] of [
    ["", "### 前の版"],
    ["", "###### 画面"],
    ["- ```sh\n  # 例\n  ```", "# 次"],
    ["~~~~\n# 例\n~~~\n# 例\n~~~~", "   ## 次"],
    ["- ```a``` が動く", "## 次"],
    ["- `<!--` を書く", "## 次\n`-->`"],
  ]) {
    const body = `## 受入条件\n${inner}\n- A が動く\n${next}\n- B が動く`;
    assert.equal(inCriteria(body, left("A が動く")), true, body);
    assert.equal(inCriteria(body, left("B が動く")), false, body);
  }
});

it("sameScope: チェックの印・空行・ほかの節の違いは無視し、文の違いは見る", () => {
  const now = BODY.replace("[ ] A", "[X] A").replace("- C", "- D").replace("\n\n- [", "\n- [");
  assert.equal(sameScope(BODY, now), true);
  assert.equal(sameScope(BODY, BODY.replace("速く", "安く")), false);
  assert.equal(sameScope(BODY, BODY.replace("B が動く", "B が速く動く")), false);
  assert.equal(sameScope(BODY, BODY.replace("- [x] B", "- [ ] 足した\n- [x] B")), false);
  const hidden = BODY.replace("- [x] B", "<!--\n## 例\n-->\n- [x] B");
  assert.equal(sameScope(hidden, hidden.replace("B が動く", "B が速く動く")), false);
});

it("sameScope: どちらかの見出しか中身が無ければ、変わっていなくても同じと言わない", () => {
  const same = (body: string) => sameScope(body, body);
  assert.equal(same(BODY.replace("## 目的", "")), false);
  assert.equal(same(BODY.replace("## 受入条件", "")), false);
  assert.equal(same(BODY.replace("速くする。", "### 目的\n速くする。")), false, "前の版の写しだけ");
});

it("前の残りの一部だけになったときだけ、減ったとする（reduced）", () => {
  assert.equal(reduced(left("A", "B"), left("- [ ] A")), true);
  assert.equal(reduced(left("A", "B"), left("B", "A")), false);
  assert.equal(reduced(left("A"), left("A", "B")), false);
  assert.equal(reduced(left("A", "B"), left("C")), false, "入れ替わり");
  assert.equal(reduced(left("A", "A"), left("A")), false, "重ねて書いただけ");
});
