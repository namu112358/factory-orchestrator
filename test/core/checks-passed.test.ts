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
  type RunEvent = { action: string; conclusion?: string; name?: string; slug?: string };
  const ofRun = ({ action, conclusion, name = "scan", slug = "extra" }: RunEvent) => {
    const check_run = { ...run(name, conclusion ?? null, slug), head_sha: HEAD };
    return shaOf("check_run", { action, check_run });
  };
  const ofFailed = (name: string, slug: string) =>
    ofRun({ action: "completed", conclusion: "failure", name, slug });
  const ofSuite = ({ action, slug }: { action: string; slug: string }) =>
    shaOf("check_suite", { action, check_suite: { head_sha: HEAD, app: { slug } } });
  const ofStatus = (status: { state: string; login: string; context?: string }) => {
    const { state, login, context = "qlty check" } = status;
    return shaOf("status", { sha: HEAD, state, context, sender: { login } });
  };

  it("チェックは、通らなかった終わりだけを見る", () => {
    assert.equal(ofRun({ action: "created" }), null);
    assert.equal(ofRun({ action: "created", conclusion: "failure" }), null);
    for (const failed of ["failure", "timed_out", "cancelled", "action_required"])
      assert.equal(ofRun({ action: "completed", conclusion: failed }), HEAD, failed);
    for (const passed of ["success", "neutral", "skipped"])
      assert.equal(ofRun({ action: "completed", conclusion: passed }), null, passed);
    assert.equal(ofRun({ action: "rerequested" }), null);
    assert.equal(shaOf("check_run", { action: "created" }), null);
  });

  it("組は、終わりだけを見る", () => {
    assert.equal(ofSuite({ action: "completed", slug: "github-actions" }), HEAD);
    assert.equal(ofSuite({ action: "requested", slug: "github-actions" }), null);
  });

  it("自分と Mergify のチェックと組では、判定し直さない。同じ App のほかのチェックでは、し直す", () => {
    for (const name of ["checks-passed", "merge-approval", "Trunk Merge Protection"])
      assert.equal(ofFailed(name, "my-factory"), null, name);
    assert.equal(ofFailed("Mergify Merge Queue", "mergify"), null);
    assert.equal(ofSuite({ action: "completed", slug: "my-factory" }), null);
    assert.equal(ofSuite({ action: "completed", slug: "mergify" }), null);
    assert.equal(ofFailed("scan", "my-factory"), HEAD);
  });

  it("PR の作者が bot でない設定でも、App の ID で自分のチェックと組を見分ける", () => {
    const own = { prAuthor: "someone", appId: "12" };
    const suite = (id: number) => {
      const check_suite = { head_sha: HEAD, app: { id, slug: "my-factory" } };
      return changedChecksSha("check_suite", { action: "completed", check_suite }, own);
    };
    const ofApp = (id: number, name: string) => {
      const check_run = {
        ...run(name, "failure"),
        app: { id, slug: "my-factory" },
        head_sha: HEAD,
      };
      return changedChecksSha("check_run", { action: "completed", check_run }, own);
    };
    assert.deepEqual([suite(12), suite(13)], [null, HEAD]);
    assert.deepEqual([ofApp(12, "checks-passed"), ofApp(13, "checks-passed")], [null, HEAD]);
    assert.equal(ofApp(12, "scan"), HEAD);
  });

  it("commit status は、終わったものだけを見る。数えないものは見ない", () => {
    assert.equal(ofStatus({ state: "pending", login: "someone" }), null);
    for (const state of ["success", "failure", "error"])
      assert.equal(ofStatus({ state, login: "someone" }), HEAD, state);
    assert.equal(ofStatus({ state: "success", login: "mergify[bot]" }), null);
    assert.equal(
      ofStatus({ state: "failure", login: "someone", context: "Trunk Merge Protection" }),
      null,
    );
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

  const MAIN = { repository: { default_branch: "main" } };
  const QUEUE = "mergify/merge-queue/0a1b2c";

  it("既定のブランチと列の試しの commit は捨てる。ブランチが分からなければ捨てない", () => {
    const ofBranch = (head_branch: string | null) => {
      const check_suite = { head_branch, head_sha: HEAD, app: { slug: "extra" } };
      const check_run = { ...run("scan", "failure", "extra"), head_sha: HEAD, check_suite };
      return [
        shaOf("check_run", { action: "completed", check_run, ...MAIN }),
        shaOf("check_suite", { action: "completed", check_suite, ...MAIN }),
      ];
    };
    for (const off of ["main", QUEUE]) assert.deepEqual(ofBranch(off), [null, null], off);
    for (const on of ["topic", "main-2", null])
      assert.deepEqual(ofBranch(on), [HEAD, HEAD], `${on}`);
  });

  it("commit status は、付いた commit を頭に持つブランチで、列の試しかを見分ける", () => {
    const at = (name: string, sha = HEAD) => ({ name, commit: { sha } });
    const ofBranches = (...branches: object[]) => {
      const sender = { login: "someone" };
      return shaOf("status", {
        sha: HEAD,
        state: "failure",
        context: "q",
        sender,
        branches,
        ...MAIN,
      });
    };
    const later = "b2".repeat(20);
    assert.equal(ofBranches(at("main")), null);
    assert.equal(ofBranches(at("main", later), at("topic", later)), null);
    assert.equal(ofBranches(at(QUEUE)), null);
    assert.equal(ofBranches(at("topic"), at(QUEUE, later)), HEAD);
    assert.equal(ofBranches(at(QUEUE, later)), HEAD);
    assert.equal(ofBranches(), HEAD);
  });

  it("PR は、このリポジトリのブランチから出たものだけを、名前で捨てる", () => {
    const ofPull = (ref: string, from: string) => {
      const head = { sha: HEAD, ref, repo: { full_name: from } };
      const pull_request = { head, base: { repo: { full_name: "o/r" } } };
      return shaOf("pull_request", { action: "synchronize", pull_request, ...MAIN });
    };
    assert.deepEqual([ofPull("main", "o/r"), ofPull(QUEUE, "o/r")], [null, null]);
    assert.deepEqual([ofPull("main", "fork/r"), ofPull("topic", "o/r")], [HEAD, HEAD]);
  });
});
