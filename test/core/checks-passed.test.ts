/** 付いたチェックが全部通ったかの答え。値はすべて作り物 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SONAR_CHECK } from "../../src/flow/core/rules.ts";
import {
  changedChecksSha,
  checksPassedRun,
  openChecks,
  UNREAD,
} from "../../src/github/core/checks-passed.ts";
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

describe("判定し直す出来事", () => {
  const BOT = { prAuthor: "my-factory[bot]", appId: "12" };
  const HEAD = "a1".repeat(20);
  const shaOf = (event: string, payload: object) => changedChecksSha(event, payload, BOT);
  const ofRun = (action: string, conclusion: string | null, name = "scan", slug = "extra") =>
    shaOf("check_run", { action, check_run: { ...run(name, conclusion, slug), head_sha: HEAD } });
  const ofSuite = (action: string, slug: string) =>
    shaOf("check_suite", { action, check_suite: { head_sha: HEAD, app: { slug } } });
  const ofStatus = (state: string, login: string, context = "qlty check") =>
    shaOf("status", { sha: HEAD, state, context, sender: { login } });

  it("チェックは、始まりと、通らなかった終わりだけを見る", () => {
    assert.equal(ofRun("created", null), HEAD);
    assert.equal(ofRun("created", "success"), HEAD);
    for (const failed of ["failure", "timed_out", "cancelled", "action_required"])
      assert.equal(ofRun("completed", failed), HEAD, failed);
    for (const passed of ["success", "neutral", "skipped"])
      assert.equal(ofRun("completed", passed), null, passed);
    assert.equal(ofRun("rerequested", null), null);
    assert.equal(shaOf("check_run", { action: "created" }), null);
  });

  it("組は、終わりだけを見る", () => {
    assert.equal(ofSuite("completed", "github-actions"), HEAD);
    assert.equal(ofSuite("requested", "github-actions"), null);
  });

  it("自分と Mergify のチェックと組では、判定し直さない。同じ App のほかのチェックでは、し直す", () => {
    for (const name of ["checks-passed", "merge-approval", "Trunk Merge Protection"])
      for (const action of ["created", "completed"])
        assert.equal(ofRun(action, "failure", name, "my-factory"), null, `${name} ${action}`);
    assert.equal(ofRun("created", null, "Mergify Merge Queue", "mergify"), null);
    assert.equal(ofSuite("completed", "my-factory"), null);
    assert.equal(ofSuite("completed", "mergify"), null);
    assert.equal(ofRun("created", null, "scan", "my-factory"), HEAD);
  });

  it("PR の作者が bot でない設定でも、App の ID で自分のチェックと組を見分ける", () => {
    const own = { prAuthor: "someone", appId: "12" };
    const suite = (id: number) => {
      const check_suite = { head_sha: HEAD, app: { id, slug: "my-factory" } };
      return changedChecksSha("check_suite", { action: "completed", check_suite }, own);
    };
    const ofApp = (id: number, name: string) => {
      const check_run = { ...run(name, null), app: { id, slug: "my-factory" }, head_sha: HEAD };
      return changedChecksSha("check_run", { action: "created", check_run }, own);
    };
    assert.deepEqual([suite(12), suite(13)], [null, HEAD]);
    assert.deepEqual([ofApp(12, "checks-passed"), ofApp(13, "checks-passed")], [null, HEAD]);
    assert.equal(ofApp(12, "scan"), HEAD);
  });

  it("commit status は、流れている途中も見る。数えないものは見ない", () => {
    for (const state of ["pending", "success", "failure", "error"])
      assert.equal(ofStatus(state, "someone"), HEAD, state);
    assert.equal(ofStatus("success", "mergify[bot]"), null);
    assert.equal(ofStatus("failure", "someone", "Trunk Merge Protection"), null);
  });

  it("PR は、頭の commit が替わりうる出来事だけを見る", () => {
    const ofPull = (action: string) =>
      shaOf("pull_request", { action, pull_request: { head: { sha: HEAD } } });
    for (const action of ["opened", "reopened", "synchronize"])
      assert.equal(ofPull(action), HEAD, action);
    for (const action of ["edited", "labeled", "closed"])
      assert.equal(ofPull(action), null, action);
    const pull_request = { head: { sha: HEAD } };
    assert.equal(shaOf("pull_request_review", { action: "submitted", pull_request }), null);
  });
});
