import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ownedPaths } from "../../src/dispatch/core/codeowners.ts";
import { costOf, reserveFor, riskCaps } from "../../src/dispatch/core/pull-risk-caps.ts";
import {
  keptVerdict,
  MAX_FILES,
  readPathOf,
  readProblem,
  riskAnswer,
  targetPullOf,
  tooLarge,
  type Verdict,
  withoutPurpose,
  withOwners,
} from "../../src/dispatch/core/pull-risk.ts";
import { pullRiskRequestOf } from "../../src/github/core/pull-risk-request.ts";

const SHA = "a".repeat(40);
const pull = (over: object = {}) => ({
  number: 7,
  state: "open",
  draft: false,
  title: "題",
  body: "本文",
  changed_files: 2,
  head: { ref: "dev/x", sha: SHA },
  base: { ref: "main", sha: "b".repeat(40) },
  ...over,
});

describe("頼むとき（pullRiskRequestOf）", () => {
  const ask = (action: string, over: object = {}, more: object = {}) =>
    pullRiskRequestOf("pull_request", { action, pull_request: pull(over), ...more }, "main");

  it("push・Ready・向き先の変更で頼み、題だけの編集・draft・ほかの向き先では頼まない", () => {
    const request = { kind: "pull-risk", pr: 7, sha: SHA };
    for (const action of ["opened", "synchronize", "reopened", "ready_for_review"])
      assert.deepEqual(ask(action), request);
    assert.deepEqual(ask("edited", {}, { changes: { base: { ref: { from: "dev" } } } }), request);
    assert.equal(ask("edited", {}, { changes: { title: { from: "前" } } }), null);
    assert.equal(ask("closed"), null);
    assert.equal(ask("synchronize", { draft: true }), null);
    assert.equal(ask("synchronize", { base: { ref: "dev", sha: SHA } }), null);
  });
});

describe("判定する PR（targetPullOf）", () => {
  it("頼まれた後に進んだ・閉じた・draft に戻った・向き先が替わった PR は判定しない", () => {
    assert.equal(targetPullOf(pull(), { sha: SHA, into: "main" })?.number, 7);
    for (const over of [
      { head: { ref: "dev/x", sha: "c".repeat(40) } },
      { state: "closed" },
      { draft: true },
      { base: { ref: "dev", sha: SHA } },
      { head: { ref: "dependabot/npm/x", sha: SHA } },
      { head: { ref: "release-please--branches--main", sha: SHA } },
    ])
      assert.equal(targetPullOf(pull(over), { sha: SHA, into: "main" }), null);
  });

  it("ファイルの数が読めなければ、多すぎるものとして扱う", () => {
    const target = targetPullOf(pull({ changed_files: undefined }), { sha: SHA, into: "main" });
    assert.equal(tooLarge(target?.changedFiles ?? 0, "")?.level, "severe");
  });
});

describe("Claude に聞かずに決めるもの", () => {
  it("読み切れない差分は severe にする", () => {
    assert.equal(tooLarge(MAX_FILES, "x"), null);
    assert.equal(tooLarge(MAX_FILES + 1, "x")?.level, "severe");
    assert.equal(tooLarge(1, null)?.level, "severe");
    assert.equal(tooLarge(1, "x".repeat(300_001))?.level, "severe");
  });

  it("閉じる Issue も目的の節の中身も無ければ severe にする", () => {
    const issue = { number: 1, title: "", body: "" };
    assert.equal(withoutPurpose("", [issue]), null);
    assert.equal(withoutPurpose("## なぜ必要か\n\n壊れるため\n", []), null);
    assert.equal(withoutPurpose("", [])?.level, "severe");
    assert.equal(
      withoutPurpose("## なぜ\n\n<!-- 説明\n文 -->\n\n## 証拠\nある", [])?.level,
      "severe",
    );
  });

  it("critical・severe は次の commit でも下げず、軽い段は決め直す", () => {
    assert.equal(keptVerdict("critical")?.level, "critical");
    assert.equal(keptVerdict("severe")?.level, "severe");
    for (const level of ["moderate", "minor", null]) assert.equal(keptVerdict(level), null);
  });

  it("持ち主のいるファイルを変える minor だけを moderate に上げる", () => {
    const verdict = (level: Verdict["level"]): Verdict => ({
      level,
      reasons: [],
      source: "claude",
    });
    assert.equal(withOwners(verdict("minor"), ["a"]).level, "moderate");
    assert.equal(withOwners(verdict("minor"), []).level, "minor");
    assert.equal(withOwners(verdict("critical"), ["a"]).level, "critical");
  });
});

describe("Claude に聞く回数と費用の上限（riskCaps）", () => {
  it("置いていない・読めない値は既定にし、0 は 1 回も聞かない", () => {
    const usual = { perDay: 30, perPull: 5, costPerDay: 20_000_000 };
    assert.deepEqual(riskCaps({}), usual);
    for (const bad of ["", "many", "-1", "1.5", "Infinity"])
      assert.deepEqual(
        riskCaps({
          PULL_RISK_RUNS_PER_DAY: bad,
          PULL_RISK_RUNS_PER_PULL: bad,
          PULL_RISK_USD_PER_DAY: bad,
        }),
        usual,
      );
    assert.deepEqual(riskCaps({ PULL_RISK_RUNS_PER_DAY: "0", PULL_RISK_RUNS_PER_PULL: " 9 " }), {
      ...usual,
      perDay: 0,
      perPull: 9,
    });
    assert.equal(riskCaps({ PULL_RISK_USD_PER_DAY: "3" }).costPerDay, 3_000_000);
  });

  it("費用は単価から数え、取り置く額は、上限まで長い問いでも 1 日の既定に収まる", () => {
    const million = { input: 1e6, cacheWrite: 1e6, cacheRead: 1e6, output: 1e6 };
    assert.equal(costOf(million), 29_200_000);
    const longest = reserveFor(400_000);
    assert.ok(longest > reserveFor(10_000));
    assert.ok(longest < riskCaps({}).costPerDay);
  });
});

describe("答えの読み方（riskAnswer）", () => {
  const minor = JSON.stringify({ risk: "minor", reasons: ["文だけ"] });

  it("形の合う答えはそのまま使い、断り・途中切れ・ほかの値は severe にする", () => {
    assert.deepEqual(riskAnswer("end_turn", minor), {
      level: "minor",
      reasons: ["文だけ"],
      source: "claude",
    });
    for (const [stop, answer] of [
      ["refusal", minor],
      ["max_tokens", minor],
      ["end_turn", "minor"],
      ["end_turn", JSON.stringify({ risk: "moderate", reasons: [] })],
    ] as const)
      assert.equal(riskAnswer(stop, answer).level, "severe");
  });
});

describe("read_file の渡し方", () => {
  it("リポジトリの外を指しうるパスは断る", () => {
    assert.equal(readPathOf({ path: "src/a.ts" }), "src/a.ts");
    for (const path of ["../x", "a/../../x", "/etc/passwd", "", ".", "a//b"])
      assert.equal(readPathOf({ path }), null);
    assert.equal(readPathOf({}), null);
  });

  it("無いもの・大きいファイル・合わせて多すぎる分は、理由を返して渡さない", () => {
    assert.notEqual(readProblem(null, { reads: 1, chars: 0 }), null);
    assert.notEqual(readProblem(undefined, { reads: 1, chars: 0 }), null);
    assert.equal(readProblem("x", { reads: 1, chars: 0 }), null);
    assert.notEqual(readProblem("x".repeat(100_001), { reads: 1, chars: 0 }), null);
    assert.notEqual(readProblem("xx", { reads: 1, chars: 299_999 }), null);
  });
});

describe("CODEOWNERS の当て方（ownedPaths）", () => {
  const owned = (rules: string, ...paths: string[]) => ownedPaths(rules, paths);

  it("根から・どの深さでも・直下だけ、を書き方で分ける", () => {
    assert.deepEqual(owned("/src/ @a", "src/a.ts", "x/src/a.ts"), ["src/a.ts"]);
    assert.deepEqual(owned("secrets @a", "x/secrets/key", "secretsx"), ["x/secrets/key"]);
    assert.deepEqual(owned("docs/* @a", "docs/a.md", "docs/x/a.md"), ["docs/a.md"]);
    assert.deepEqual(owned("*.sql @a", "db/x/1.sql", "db/x.sqlx"), ["db/x/1.sql"]);
    assert.deepEqual(owned("/a/**/z @a", "a/z", "a/b/c/z", "b/a/z"), ["a/z", "a/b/c/z"]);
  });

  it("`?` は 1 文字、`**` を重ねた書き方も、すぐに答える", () => {
    assert.deepEqual(owned("/a?.ts @a", "ab.ts", "a.ts", "a/.ts"), ["ab.ts"]);
    assert.deepEqual(owned("/constructor @a", "constructor"), ["constructor"]);
    const deep = "a/".repeat(60);
    assert.deepEqual(owned(`/${"**/".repeat(40)}z @a`, `${deep}b`, `${deep}z`), [`${deep}z`]);
  });

  it("後の行が勝ち、持ち主の無い行は外す。コメントは読まない", () => {
    const rules = "# 決まり\n* @a\n/docs/ # 外す\n/docs/key.md @b # 戻す\n";
    assert.deepEqual(owned(rules, "x", "docs/a.md", "docs/key.md"), ["x", "docs/key.md"]);
    assert.deepEqual(owned("", "x"), []);
  });
});
