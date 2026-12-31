/**
 * 人の名義でマージに進めない PR を見つける判定（src/github/core/human-pull.ts）。決まりは、このリポジトリの本物の `.mergify.yml` で確かめる。
 * ログイン名はすべて作り物。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { ROUTINE_PR_AUTHOR } from "../../src/flow/core/rules.ts";
import { blockedPull, humanPulls } from "../../src/github/core/human-pull.ts";
import { configFrom, limitsAuthor } from "../../src/github/core/merge-protections.ts";

const HOUR = 3_600_000;
const NOW = Date.UTC(2031, 0, 10, 12);
const ago = (hours: number) => new Date(NOW - hours * HOUR).toISOString();
const REPO = "namu112358/factory-orchestrator";

const row = (over: Record<string, unknown> = {}) => ({
  number: 7,
  title: "題",
  pull_request: {},
  user: { login: "dev-a", type: "User" },
  labels: [],
  assignees: [{ login: "dev-b" }],
  created_at: ago(5),
  ...over,
});
const numbers = (...list: unknown[]) => humanPulls(list, ROUTINE_PR_AUTHOR).map((p) => p.pr);

describe("humanPulls", () => {
  it("人の名義の PR を古い順に選ぶ。知らせる人は担当者、いなければ作った人", () => {
    const found = humanPulls(
      [row(), row({ number: 8, created_at: ago(9), assignees: [], draft: true })],
      ROUTINE_PR_AUTHOR,
    );
    assert.deepEqual(
      found.map((p) => [p.pr, p.people]),
      [
        [8, ["dev-a"]],
        [7, ["dev-b"]],
      ],
    );
  });

  it("Issue・bot の PR・next:human の PR は選ばない", () => {
    const { pull_request: _, ...issue } = row();
    assert.deepEqual(numbers(issue), []);
    for (const name of [ROUTINE_PR_AUTHOR, "github-actions[bot]", "mergify[bot]", "renovate[bot]"])
      assert.deepEqual(numbers(row({ user: { login: name, type: "Bot" } })), [], name);
    assert.deepEqual(numbers(row({ user: { login: "Copilot", type: "Bot" } })), []);
    assert.deepEqual(numbers(row({ labels: [{ name: "next:human" }] })), []);
  });

  it("PR を作るアカウントに人のアカウントを置いたリポジトリでは、その PR を人の名義と数えない", () => {
    assert.deepEqual(humanPulls([row()], "Dev-A"), []);
  });
});

const own = configFrom(readFileSync(".mergify.yml", "utf8")).protections;
const pull = (over: Record<string, unknown> = {}) => ({
  number: 7,
  state: "open",
  user: { login: "dev-a" },
  head: { ref: "topic", repo: { full_name: REPO } },
  base: { ref: "main", repo: { full_name: REPO, default_branch: "main" } },
  ...over,
});
const blocks = (json: unknown, rules = own) => blockedPull(json, rules, ROUTINE_PR_AUTHOR);

describe("blockedPull", () => {
  it("このリポジトリの決まりでは、人の名義の PR は main に入らない。fork からでも同じ", () => {
    assert.equal(limitsAuthor(own), true);
    assert.equal(blocks(pull()), true);
    const fork = { ref: "topic", repo: { full_name: "stranger/repo" } };
    assert.equal(blocks(pull({ head: fork })), true);
    assert.equal(blocks(pull({ head: { ref: "topic", repo: null } })), true);
  });

  it("bot の PR・ほかの PR に積んだ PR・閉じた PR は当たらない", () => {
    assert.equal(blocks(pull({ user: { login: ROUTINE_PR_AUTHOR } })), false);
    const base = { ref: "lower", repo: { full_name: REPO, default_branch: "main" } };
    assert.equal(blocks(pull({ base })), false);
    assert.equal(blocks(pull({ state: "closed" })), false);
  });

  it("作者で止める決まりの無いリポジトリでは当たらない", () => {
    const rules = configFrom(
      'merge_protections:\n  - name: CI\n    if: ["base=main"]\n    success_conditions: ["check-success=ci"]\n',
    ).protections;
    assert.equal(limitsAuthor(rules), false);
    assert.equal(blocks(pull(), rules), false);
  });

  it("作者を替えても止まる PR は、作り直しても進まないので当たらない", () => {
    const rules = configFrom(
      'merge_protections:\n  - name: 名前\n    if: ["base=main"]\n    success_conditions: ["head~=^feat/", "author~=\\\\[bot\\\\]$"]\n',
    ).protections;
    assert.equal(blocks(pull(), rules), false);
    assert.equal(blocks(pull({ head: { ref: "feat/a", repo: { full_name: REPO } } }), rules), true);
  });
});
