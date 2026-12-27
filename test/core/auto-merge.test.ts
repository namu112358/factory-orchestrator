/** `.mergify.yml` の auto_merge_conditions の読み方と、自分で列に入れる PR の決め方。値はすべて作り物 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { stillAt } from "../../src/dispatch/core/trunk-enqueue.ts";
import {
  configFrom,
  entering,
  judgeAutoMerge,
  summaryOf,
  type Verdict,
} from "../../src/github/core/merge-protections.ts";
import type { Fact } from "../../src/github/core/mergify-condition.ts";
import { type Read, verdictOf } from "../../src/github/pull-verdict.ts";

const autoMergeOf = (source: string) => configFrom(source).autoMerge;

const settings = (conditions: string) =>
  `merge_protections_settings:\n  auto_merge_conditions: ${conditions}\n`;

const facts = (over: [string, Fact][] = []) =>
  new Map<string, Fact>([["draft", false], ["base", "main"], ["author", "someone"], ...over]);

const judged = (conditions: string, over: [string, Fact][] = []) =>
  judgeAutoMerge(autoMergeOf(settings(conditions)) ?? [], facts(over), { pr: 7, own: "met" });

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
    assert.deepEqual(judged("[base=main, author=someone]"), {
      pr: 7,
      own: "met",
      outcome: "met",
      left: [],
    });
    assert.deepEqual(judged("[base=main, author=other]").left, ["author=other"]);
    assert.equal(judged("[知らない=1]").outcome, "unknown");
    for (const conditions of ["true", "[-draft]"])
      assert.deepEqual(judged(conditions, [["draft", true]]), {
        pr: 7,
        own: "met",
        outcome: "unmet",
        left: ["-draft"],
      });
  });

  it("決まりを満たした PR だけを、条件に合えば入れる。当たる決まりが無ければ入れない", () => {
    const met = judged("true");
    const other = { ...judged("[author=other]"), pr: 8 };
    const of = (outcome: Verdict["outcome"]): Verdict => ({
      outcome,
      rules: [],
      autoMerge: [met, other],
    });
    assert.deepEqual(entering(of("met")), [7]);
    for (const outcome of ["none", "waiting", "unmet", "unknown"] as const)
      assert.deepEqual(entering(of(outcome)), []);
    assert.deepEqual(entering({ outcome: "met", rules: [] }), []);
    assert.match(summaryOf(of("met")), /#7: 列に入れる[^]*#8: まだ入れない[^]*`author=other`/u);
    assert.match(summaryOf(of("unmet")), /#7: まだ入れない/u);
  });

  it("同じ commit のほかの PR が満たしても、当たる決まりの無い PR は入れない", async () => {
    const config = `merge_protections: [{ name: 例, if: [base=main], success_conditions: [-draft] }]\n${settings("true")}`;
    const sha = "a1".repeat(20);
    const repo = { full_name: "owner/repo", default_branch: "main" };
    const pullTo = (number: number, ref: string) => ({
      number,
      state: "open",
      title: "",
      body: null,
      draft: false,
      changed_files: 1,
      user: { login: "someone" },
      labels: [],
      head: { ref: "topic", sha, repo },
      base: { ref, sha: "", repo },
    });
    const pulls = [pullTo(1, "main"), pullTo(2, "release")];
    const answers: Record<string, unknown> = {
      "contents/.mergify.yml": { content: Buffer.from(config).toString("base64") },
      pulls,
      "actions/runs": { workflow_runs: [] },
      [`commits/${sha}/check-runs`]: { check_runs: [] },
      ...Object.fromEntries(
        pulls.flatMap((p) => [
          [`pulls/${p.number}`, p],
          [`pulls/${p.number}/files`, [{ filename: "a.ts" }]],
          [`compare/${p.base.ref}...${sha}`, { behind_by: 0 }],
        ]),
      ),
    };
    const read = ((path: string) => Promise.resolve(answers[path] ?? [])) as Read;
    const verdict = await verdictOf(read, sha);
    assert.equal(verdict?.outcome, "met");
    assert.deepEqual(entering(verdict), [1]);
    assert.match(summaryOf(verdict), /#2: まだ入れない（条件は満たした・当たる決まりが無い）/u);
  });

  it("書く直前に、開いていて draft でなく、頭の commit が同じときだけ頼む", () => {
    const pull = { state: "open", draft: false, head: { sha: "a" } };
    assert.equal(stillAt(pull, "a"), true);
    for (const over of [{ state: "closed" }, { draft: true }, { head: { sha: "b" } }])
      assert.equal(stillAt({ ...pull, ...over }, "a"), false);
  });
});
