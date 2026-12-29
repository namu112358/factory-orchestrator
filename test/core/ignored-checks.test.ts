/**
 * App のチェックを、リポジトリごとに合否と直しから外す設定（IGNORED_CHECKS）。値はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { GATE_CHECKS } from "../../src/flow/core/rules.ts";
import { toTurnEvent } from "../../src/github/core/github.ts";
import { readChecks, readsCheck } from "../../src/github/core/observe.ts";
import { DEFAULT_NAMING, parseNaming } from "../../src/repository/core/naming.ts";

const CODACY = { name: "Codacy Static Code Analysis", appSlug: "codacy-production" };
const SCENE = { name: "CodeScene Code Health Review (main)", appSlug: "codescene-access" };
const SONAR = { name: "SonarCloud Code Analysis", appSlug: "sonarqubecloud" };
const { naming: IGNORING, problems } = parseNaming({
  IGNORED_CHECKS: `${SCENE.name}, ${CODACY.name}`,
});

const done = ({ name, appSlug }: { name: string; appSlug: string }, conclusion = "success") => ({
  name,
  status: "completed",
  conclusion,
  app: { slug: appSlug },
});
const PASSED = ["check", "pr-title"].map((name) => done({ name, appSlug: "github-actions" }));
const FAILED = [done(SCENE, "failure"), done(CODACY, "action_required")];
const KNOWN = GATE_CHECKS.map((g) => g.name);

describe("IGNORED_CHECKS", () => {
  it("無い・空なら外さない。App のチェックでない名前は使わず、理由を残す", () => {
    assert.deepEqual(problems, []);
    assert.deepEqual(IGNORING.ignoredChecks, [SCENE.name, CODACY.name]);
    for (const raw of [undefined, "", " , "]) {
      const none = parseNaming({ IGNORED_CHECKS: raw });
      assert.deepEqual([none.naming.ignoredChecks, none.problems], [[], []]);
    }
    const typo = parseNaming({ IGNORED_CHECKS: `CodeScene,check,${CODACY.name}` });
    assert.deepEqual(typo.naming.ignoredChecks, [CODACY.name]);
    assert.equal(typo.problems.length, 1);
  });

  it("外したチェックが落ちても、ほかが通れば CI は通ったと読む。設定が無ければ失敗のまま", () => {
    const json = { check_runs: [...PASSED, ...FAILED, done(SONAR)] };
    assert.equal(readChecks(json, IGNORING).ci.state, "success");
    assert.equal(readChecks(json, DEFAULT_NAMING).ci.state, "failure");
  });

  it("外していないチェックの失敗は、今までどおり失敗", () => {
    const json = { check_runs: [...PASSED, ...FAILED, done(SONAR, "failure")] };
    assert.equal(readChecks(json, IGNORING).ci.state, "failure");
  });

  it("外したチェックは、付いたとも欠けたとも数えない（前に付いて覚えていても）", () => {
    const { gateSeen, gateMissing } = readChecks(
      { check_runs: [...PASSED, done(SCENE), done(SONAR)] },
      IGNORING,
      KNOWN,
    );
    assert.deepEqual(gateSeen, [SONAR.name]);
    assert.ok(![SCENE.name, CODACY.name].some((name) => gateMissing.includes(name)));
  });

  it("外したチェックの出来事では、番を動かさず、見直さない", () => {
    const repo = { id: 1 };
    const event = ({ name, appSlug }: typeof CODACY, naming = IGNORING) => {
      const pull = { number: 20, head: { ref: "claude/issue-7", sha: "a1", repo }, base: { repo } };
      const run = { ...done({ name, appSlug }, "failure"), head_sha: "a1", pull_requests: [pull] };
      return toTurnEvent("check_run", { action: "completed", check_run: run }, 0, {}, naming);
    };
    for (const check of [CODACY, SCENE]) {
      assert.equal(event(check), null, check.name);
      assert.equal(readsCheck(check, IGNORING), false, check.name);
      assert.equal(event(check, DEFAULT_NAMING)?.event.type, "ci-failed", check.name);
    }
    assert.equal(event(SONAR)?.event.type, "ci-failed");
  });
});
