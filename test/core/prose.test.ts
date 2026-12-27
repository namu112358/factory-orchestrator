/**
 * コードの囲みの始まりの読み方と、例として書いたものを除いた行（Issue #1221）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { fenceOf, proseLines } from "../../src/github/core/prose.ts";

const fence = (mark: string, indent: number) => ({ kind: "fence", mark, indent });

describe("囲みの始まり（fenceOf）", () => {
  it("3 つ以上の「`」か「~」を、続く文字に関わらず読む", () => {
    assert.deepEqual(fenceOf("```"), fence("```", 0));
    assert.deepEqual(fenceOf("`````ts"), fence("`````", 0));
    assert.deepEqual(fenceOf("~~~"), fence("~~~", 0));
    assert.deepEqual(fenceOf("~~~~ text ~~~"), fence("~~~~", 0));
    assert.deepEqual(fenceOf("~~~ `x`"), fence("~~~", 0));
  });

  it("字下げと箇条書きの印の幅を、indent に入れる", () => {
    assert.deepEqual(fenceOf("  ```"), fence("```", 2));
    assert.deepEqual(fenceOf("\t~~~"), fence("~~~", 1));
    assert.deepEqual(fenceOf("- ```sh"), fence("```", 2));
    assert.deepEqual(fenceOf("* ~~~"), fence("~~~", 2));
    assert.deepEqual(fenceOf("+   ```"), fence("```", 4));
    assert.deepEqual(fenceOf("1. ```"), fence("```", 3));
    assert.deepEqual(fenceOf("10) ~~~"), fence("~~~", 4));
    assert.deepEqual(fenceOf("  - 1. ```"), fence("```", 7), "重ねた箇条書き");
    assert.deepEqual(fenceOf("123456789. ```"), fence("```", 11));
  });

  it("囲みの始まりでない行は null", () => {
    for (const line of [
      "",
      "文",
      "``",
      "~~",
      "```x```",
      "- ```x``` と書く",
      "````x`",
      "文 ```",
      "-```",
      "1.```",
      "1234567890. ```",
      "> ```",
    ]) {
      assert.equal(fenceOf(line), null, line);
    }
  });
});

describe("例を除いた行（proseLines）", () => {
  it("箇条書きから始まる囲みの中を除き、閉じた後の行を残す", () => {
    for (const [start, end] of [
      ["~~~", "~~~"],
      ["- ```sh", "  ```"],
      ["1. ```", "   ```"],
      ["10) ~~~", "    ~~~~"],
    ]) {
      assert.deepEqual(proseLines(`前\n${start}\n中\n${end}\n後`), ["前", "後"], start);
    }
  });

  it("1 行で閉じる「```x```」は囲みにせず、後ろの行を残す", () => {
    assert.deepEqual(proseLines("- ```x```\n後").at(-1), "後");
  });

  it("印の種類や長さが違う行と、始まりより 4 つ以上深い字下げの行では閉じない", () => {
    assert.deepEqual(proseLines("```\n~~~\n中\n```\n後"), ["後"]);
    assert.deepEqual(proseLines("````\n```\n中\n````\n後"), ["後"]);
    assert.deepEqual(proseLines("```\n    ```\n中\n```\n後"), ["後"]);
    assert.deepEqual(proseLines("```\n   ```\n後"), ["後"]);
  });
});
