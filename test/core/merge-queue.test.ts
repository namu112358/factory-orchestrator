/**
 * Trunk Merge Queue に入れる形（.github/workflows/merge-queue.yml・.trunk/trunk.yaml・.github/rulesets/）。
 * 門（main の ruleset の必須チェック）と列の試しで待つチェックを、係が読むチェック（src/flow/core/rules.ts）と合わせる。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  CI_CHECK_NAMES,
  GATE_CHECKS,
  PULLFROG_APP_SLUG,
  PULLFROG_CHECK_NAME,
  ROUTINE_PR_AUTHOR,
  TITLE_CHECK_NAME,
} from "../../src/flow/core/rules.ts";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

/** チェックを付ける GitHub の App の id（check-runs の app.id）。必須チェックは、付けた App まで縛る */
const APP_IDS: Readonly<Record<string, number>> = {
  "github-actions": 15368,
  [PULLFROG_APP_SLUG]: 1768019,
  sonarqubecloud: 12526,
  "socket-security": 156372,
  "aikido-pr-checks": 898896,
};

type Ruleset = {
  target: string;
  enforcement: string;
  conditions: { ref_name: { include: string[]; exclude: string[] } };
  bypass_actors: { actor_id: number; actor_type: string; bypass_mode: string }[];
  rules: {
    type: string;
    parameters?: {
      strict_required_status_checks_policy?: boolean;
      required_status_checks?: { context: string; integration_id?: number }[];
    };
  }[];
};

/**
 * 係の bot の PR が番人のパスに当たれば、持ち主の Approve を待つチェック（.github/workflows/owner-approval.yml）。係は読まない
 * （落ちても直しの回を起こさず、Approve 待ちのまま人を待つ）ので、src/flow/core/rules.ts には置かない
 */
const OWNER_APPROVAL_CHECK_NAME = "owner-approval";

const ruleset = (name: string) => JSON.parse(read(`.github/rulesets/${name}`)) as Ruleset;

/** 管理者が PR を通して迂回できるだけ（Trunk と Trunk Sudo の App は、入れた後に画面で足す。id が入れる前に分からない） */
function checkCommon(r: Ruleset): void {
  assert.equal(r.target, "branch");
  assert.equal(r.enforcement, "active");
  assert.deepEqual(r.conditions, { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } });
  assert.deepEqual(r.bypass_actors, [
    { actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "pull_request" },
  ]);
}

describe("main の ruleset（.github/rulesets/）", () => {
  it("更新の制限は、必須チェックと別の ruleset にする（Trunk は更新の制限だけを迂回し、必須チェックは迂回しない）", () => {
    const updates = ruleset("main-updates.json");
    checkCommon(updates);
    assert.deepEqual(
      updates.rules.map((r) => r.type),
      ["update", "deletion", "creation"],
    );
  });

  it("必須チェックは、係が読む CI・題の検査・持ち主の Approve・Pullfrog の合否・App のチェックを、付けた App まで縛って求める", () => {
    const checks = ruleset("main-checks.json");
    checkCommon(checks);
    assert.deepEqual(
      checks.rules.map((r) => r.type),
      ["required_status_checks", "required_linear_history"],
    );
    const required = checks.rules[0]?.parameters;
    // 土台に追いつくことは求めない（Trunk は列の試しで土台に重ねて確かめ、追いついていない PR を GitHub の API でマージする）
    assert.equal(required?.strict_required_status_checks_policy, false);
    const expected = [
      ...CI_CHECK_NAMES.map((name) => ({ name, appSlug: "github-actions" })),
      { name: OWNER_APPROVAL_CHECK_NAME, appSlug: "github-actions" },
      { name: PULLFROG_CHECK_NAME, appSlug: PULLFROG_APP_SLUG },
      ...GATE_CHECKS,
    ].map((c) => ({ context: c.name, integration_id: APP_IDS[c.appSlug] }));
    assert.ok(
      expected.every((c) => c.integration_id !== undefined),
      "どのチェックも App の id がある",
    );
    assert.deepEqual(required?.required_status_checks, expected);
  });
});

describe("列の試しで待つチェック（.trunk/trunk.yaml）", () => {
  it("CI の check だけ（題の検査は列の試しの PR で流さない。App のチェックと Pullfrog の合否は付かないことがある）", () => {
    const found = /^merge:\n {2}required_statuses:\n((?: {4}- .+\n)+)/mu.exec(
      read(".trunk/trunk.yaml"),
    );
    assert.ok(found, "merge.required_statuses がある");
    const statuses = found[1]
      .trim()
      .split("\n")
      .map((l) => l.trim().slice(2));
    assert.deepEqual(
      statuses,
      CI_CHECK_NAMES.filter((name) => name !== TITLE_CHECK_NAME),
    );
  });
});

describe("Ready の PR を列に出す（.github/workflows/merge-queue.yml）", () => {
  const workflow = read(".github/workflows/merge-queue.yml");

  it("PR を開いた・開き直した・Ready にした・頭の commit が替わったときに出す（外れた PR を Trunk は自分では戻さない）", () => {
    assert.match(
      workflow,
      /\n {2}pull_request:\n {4}types: \[opened, reopened, ready_for_review, synchronize\]\n/u,
    );
  });

  it("出すのは、このリポジトリのブランチから係の bot か持ち主が出した、draft でない、版のでない main への PR だけ", () => {
    const condition = /\n {4}if: >-\n((?: {6}.+\n)+)/u.exec(workflow);
    assert.ok(condition, "ジョブの if がある");
    assert.deepEqual(
      condition[1]
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l !== ""),
      [
        "!github.event.pull_request.draft &&",
        "github.event.pull_request.base.ref == 'main' &&",
        "github.event.pull_request.head.repo.full_name == github.repository &&",
        "!startsWith(github.event.pull_request.head.ref, 'release-please--') &&",
        `(github.event.pull_request.user.login == '${ROUTINE_PR_AUTHOR}' ||`,
        "github.event.pull_request.user.login == github.repository_owner)",
      ],
    );
  });

  it("ワークフローに権限を持たせず、鍵は環境変数で渡す（PR のコードを取り出さない）", () => {
    assert.match(workflow, /\npermissions: \{\}\n/u);
    assert.doesNotMatch(workflow, /actions\/checkout/u);
    assert.match(workflow, /\n {10}TRUNK_MERGE_TOKEN: \$\{\{ secrets\.TRUNK_MERGE_TOKEN \}\}\n/u);
    assert.equal(workflow.match(/secrets\./gu)?.length, 1);
  });
});
