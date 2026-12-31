/** draft の間に数えるチェック（除くのは、Mergify と、オーケストレーターの App が書くチェックだけ） */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { countsInDraft } from "../../src/github/core/draft-check.ts";

const BOT = { prAuthor: "My-Factory[bot]" };
const counts = (name: string, appSlug: string | null, naming = BOT) =>
  countsInDraft({ name, appSlug }, naming);

describe("draft の間に数えるチェック", () => {
  it("設定に無いチェックは、どの App のものでも数える", () => {
    assert.equal(counts("build", "github-actions"), true);
    assert.equal(counts("scan", null), true);
    assert.equal(counts("ほかの検査", "my-factory"), true);
  });

  it("Mergify の App のチェックは、名前に依らず数えない", () => {
    assert.equal(counts("Mergify Merge Queue", "mergify"), false);
    assert.equal(counts("Mergify Merge Protections", "mergify"), false);
    assert.equal(counts("Mergify Merge Protections", "github-actions"), true);
  });

  for (const name of ["merge-approval", "Trunk Merge Protection", "checks-passed"]) {
    it(`${name} は、オーケストレーターの App が付けたものだけを除く`, () => {
      assert.equal(counts(name, "my-factory"), false);
      assert.equal(counts(name, "github-actions"), true);
      assert.equal(counts(name, null), true);
    });
  }

  it("PR の作者が bot でなければ、オーケストレーターの App が分からないので除かない", () => {
    assert.equal(counts("merge-approval", "someone", { prAuthor: "someone" }), true);
  });
});
