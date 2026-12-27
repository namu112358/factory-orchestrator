/** `.mergify.yml` の auto_merge_conditions の読み方と、自分で列に入れる PR の決め方。値はすべて作り物 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  configFrom,
  entering,
  judgeAutoMerge,
  summaryOf,
  type Verdict,
} from "../../src/github/core/merge-protections.ts";
import type { Fact } from "../../src/github/core/mergify-condition.ts";

const autoMergeOf = (source: string) => configFrom(source).autoMerge;

const settings = (conditions: string) =>
  `merge_protections_settings:\n  auto_merge_conditions: ${conditions}\n`;

const facts = (over: [string, Fact][] = []) =>
  new Map<string, Fact>([["draft", false], ["base", "main"], ["author", "someone"], ...over]);

const judged = (conditions: string, over: [string, Fact][] = []) =>
  judgeAutoMerge(autoMergeOf(settings(conditions)) ?? [], facts(over), 7);

describe("Trunk Auto Merge の条件", () => {
  it("書いていなければ自分では入れず、true と空の並びは条件なし、ほかの値は断る", () => {
    for (const source of ["merge_protections: []", settings("null"), "merge_protections_settings:"])
      assert.equal(autoMergeOf(source), null, source);
    for (const conditions of ["true", "[]"])
      assert.deepEqual(autoMergeOf(settings(conditions)), [], conditions);
    for (const conditions of ["false", "base=main", "[{ xor: [draft] }]"])
      assert.throws(() => autoMergeOf(settings(conditions)), conditions);
    for (const body of ["[]", "{ auto_merge_condition: true }"])
      assert.throws(() => autoMergeOf(`merge_protections_settings: ${body}`), body);
  });

  it("合わない条件と、読めない条件を残す。draft は、設定に書いていなくても入れない", () => {
    assert.deepEqual(judged("[base=main, author=someone]"), { pr: 7, outcome: "met", left: [] });
    assert.deepEqual(judged("[base=main, author=other]").left, ["author=other"]);
    assert.equal(judged("[知らない=1]").outcome, "unknown");
    for (const conditions of ["true", "[-draft]"])
      assert.deepEqual(judged(conditions, [["draft", true]]), {
        pr: 7,
        outcome: "unmet",
        left: ["-draft"],
      });
  });

  it("決まりを満たした PR（当たる決まりが無いのも含む）だけを、条件に合えば入れる", () => {
    const met = judged("true");
    const other = { ...judged("[author=other]"), pr: 8 };
    const of = (outcome: Verdict["outcome"]): Verdict => ({
      outcome,
      rules: [],
      autoMerge: [met, other],
    });
    for (const outcome of ["met", "none"] as const) assert.deepEqual(entering(of(outcome)), [7]);
    for (const outcome of ["waiting", "unmet", "unknown"] as const)
      assert.deepEqual(entering(of(outcome)), []);
    assert.deepEqual(entering({ outcome: "met", rules: [] }), []);
    assert.match(summaryOf(of("met")), /#7: 列に入れる[^]*#8: まだ入れない[^]*`author=other`/u);
    assert.match(summaryOf(of("unmet")), /#7: まだ入れない/u);
  });
});
