/** 付いたチェックが全部通ったかの答え。値はすべて作り物 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SONAR_CHECK } from "../../src/flow/core/rules.ts";
import { checksPassedRun, openChecks, UNREAD } from "../../src/github/core/checks-passed.ts";
import { DEFAULT_NAMING } from "../../src/repository/core/naming.ts";

const run = (name: string, conclusion: string | null, slug = "github-actions") => ({
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  app: { slug },
});
type Run = ReturnType<typeof run>;

const NAMED = [run("check", "success"), run("pr-title", "success")];
const open = (check_runs: Run[], gates: string[] = []) =>
  openChecks({ check_runs }, DEFAULT_NAMING, gates);
const conclusionOf = (...given: Parameters<typeof open>) => {
  const answer = checksPassedRun("", { ...open(...given) });
  return answer.conclusion ?? answer.status;
};

describe("付いたチェックが全部通ったか", () => {
  it("必ず付くはずの名前と、覚えた門が付いていなければ、待つ", () => {
    assert.deepEqual(open([run("check", "success")]), { failed: [], waiting: ["pr-title"] });
    assert.deepEqual(open(NAMED, [SONAR_CHECK.name]).waiting, [SONAR_CHECK.name]);
    assert.equal(conclusionOf([]), "in_progress");
    assert.equal(conclusionOf(NAMED), "success");
  });

  it("落ちたものと待っているものが両方あれば、failure にし、両方の名前を出す", () => {
    const passed = open([...NAMED, run("a", "cancelled"), run("b", null), run("c", "skipped")]);
    const { conclusion, output } = checksPassedRun("", passed);
    assert.equal(conclusion, "failure");
    assert.match(output.summary, /落ちた\n\n- `a`[^]*待っている.*\n\n- `b`/u);
    assert.doesNotMatch(output.summary, /`c`/u);
  });

  it("レビューの合否は、付いていれば数え、付いていなくても待たない", () => {
    const review = run("pullfrog-approval", "failure", "pullfrog");
    assert.equal(conclusionOf([...NAMED, review]), "failure");
    assert.equal(conclusionOf([...NAMED, { ...review, conclusion: "success" }]), "success");
  });

  it("読めなければ、通ったとも落ちたともしない", () => {
    assert.equal(checksPassedRun("", UNREAD).status, "in_progress");
  });
});
