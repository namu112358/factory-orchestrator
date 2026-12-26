import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Script } from "node:vm";

import { SCRIPT } from "../../src/console/page.ts";

describe("管理画面のスクリプト", () => {
  it("ブラウザに渡す文字列が、構文として読める（1 か所でも誤ると、画面の全部が動かない）", () => {
    assert.doesNotThrow(() => new Script(SCRIPT));
  });

  it("確かめの文の改行は、本物の改行でなく、文字列の中の改行の書き方のまま渡る", () => {
    assert.match(SCRIPT, /"\\n・"/u);
  });
});
