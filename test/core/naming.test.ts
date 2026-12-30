/**
 * 名前の設定。ブランチの形・PR を作るアカウント・元のブランチ・CI のチェックの名前を、設定の値から読む。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { readyCheck } from "../../src/dispatch/core/dispatch.ts";
import { CI_CHECK_NAMES, ROUTINE_PR_AUTHOR } from "../../src/flow/core/rules.ts";
import { ignoredReason, issueOfBranch, toTurnEvent } from "../../src/github/core/github.ts";
import { prFact } from "../../src/github/core/pulls.ts";
import {
  branchFor,
  claimBranch,
  claimTools,
  DEFAULT_NAMING,
  matchBranch,
  parseNaming,
  type Naming,
} from "../../src/repository/core/naming.ts";

const T = Date.UTC(2026, 11, 16, 1, 0, 0);
const SHA = "a".repeat(40);
const REPO = { id: 1, full_name: "owner/repo" };
const FORK = { id: 2, full_name: "stranger/repo" };

/** 人ごとのブランチの形（本番の形）と、CI のまとめのチェックの名前を替えた設定 */
const PER_LOGIN = parseNaming({
  ISSUE_BRANCH: "{login}/issue-{issue}",
  ROUTINE_PR_AUTHOR: "factory-bot",
  BASE_BRANCH: "probe/setup",
  CI_CHECK_NAMES: "ci-summary",
});

const pull = (ref: string, headRepo: unknown = REPO, extra: Record<string, unknown> = {}) => ({
  number: 30,
  state: "open",
  draft: true,
  node_id: "PR_node",
  user: { login: "dev-a" },
  head: { ref, sha: SHA, repo: headRepo },
  base: { ref: "probe/setup", repo: REPO },
  ...extra,
});
const prPayload = (action: string, ref: string, headRepo: unknown = REPO) => ({
  action,
  pull_request: pull(ref, headRepo),
  sender: { login: "dev-a" },
});
const checkPayload = (name: string, conclusion: string, ref: string) => ({
  action: "completed",
  check_run: {
    id: 9,
    name,
    conclusion,
    head_sha: SHA,
    app: { slug: "github-actions" },
    pull_requests: [
      {
        number: 30,
        head: { ref, sha: SHA, repo: { id: REPO.id } },
        base: { ref: "probe/setup", repo: { id: REPO.id } },
      },
    ],
  },
});

describe("parseNaming（設定の環境変数を読む）", () => {
  it("無い・空なら既定（今の値）", () => {
    for (const vars of [{}, { ISSUE_BRANCH: "", ROUTINE_PR_AUTHOR: " ", CI_CHECK_NAMES: " , " }]) {
      const { naming, problems } = parseNaming(vars);
      assert.deepEqual(naming, DEFAULT_NAMING);
      assert.deepEqual(problems, []);
    }
    assert.deepEqual(DEFAULT_NAMING.branches, ["claude/issue-{issue}"]);
    assert.equal(DEFAULT_NAMING.prAuthor, ROUTINE_PR_AUTHOR);
    assert.equal(DEFAULT_NAMING.baseBranch, "main");
    assert.deepEqual(DEFAULT_NAMING.ciChecks, CI_CHECK_NAMES);
  });

  it("値を読む（「,」で区切って複数）", () => {
    const { naming, problems } = parseNaming({
      ISSUE_BRANCH: " {login}/issue-{issue} , claude/issue-{issue} ",
      ROUTINE_PR_AUTHOR: "factory-bot[bot]",
      BASE_BRANCH: "probe/setup",
      CI_CHECK_NAMES: "ci-summary, lint",
    });
    assert.deepEqual(problems, []);
    assert.deepEqual(naming, {
      branches: ["{login}/issue-{issue}", "claude/issue-{issue}"],
      prAuthor: "factory-bot[bot]",
      baseBranch: "probe/setup",
      ciChecks: ["ci-summary", "lint"],
      reviewCheck: DEFAULT_NAMING.reviewCheck,
      reviewMention: null,
      mergeQueue: DEFAULT_NAMING.mergeQueue,
    });
  });

  it("合わない値は使わず既定にし、理由を残す", () => {
    for (const bad of [
      "claude/issue",
      "claude/issue-{issue}-x",
      "{issue}/{issue}",
      "{login}/{login}/issue-{issue}",
      "{who}/issue-{issue}",
      "{login}{issue}",
      "claude issue-{issue}",
      "claude/(issue)-{issue}",
      "claude.x/issue-{issue}",
    ]) {
      const { naming, problems } = parseNaming({ ISSUE_BRANCH: bad });
      assert.deepEqual(naming.branches, DEFAULT_NAMING.branches, bad);
      assert.equal(problems.length, 1, bad);
    }
    const mixed = parseNaming({ ISSUE_BRANCH: "{login}/issue-{issue},bad" });
    // {login} を含まない形が無いので、既定の形を後ろに足す
    assert.deepEqual(mixed.naming.branches, ["{login}/issue-{issue}", "claude/issue-{issue}"]);
    assert.equal(mixed.problems.length, 1);
    const others = parseNaming({ ROUTINE_PR_AUTHOR: "a b", BASE_BRANCH: "main..x/ y" });
    assert.equal(others.naming.prAuthor, DEFAULT_NAMING.prAuthor);
    assert.equal(others.naming.baseBranch, DEFAULT_NAMING.baseBranch);
    assert.equal(others.problems.length, 2);
  });
});

describe("matchBranch・issueOfBranch（ブランチから Issue を引く）", () => {
  it("既定の形は今までどおり（作り直しの末尾 -r<n> も読む）", () => {
    assert.deepEqual(matchBranch("claude/issue-12"), { issue: 12, login: null, remake: null });
    assert.deepEqual(matchBranch("claude/issue-12-r2"), { issue: 12, login: null, remake: 2 });
    assert.deepEqual(matchBranch("claude/issue-12-r2-x"), { issue: 12, login: null, remake: 2 });
    assert.deepEqual(matchBranch("claude/issue-12-rework"), {
      issue: 12,
      login: null,
      remake: null,
    });
    assert.equal(issueOfBranch("dev-a/issue-12"), null);
  });

  it("人ごとの形: <ログイン名>/issue-12・<ログイン名>/issue-12-r2 は Issue 12", () => {
    const n = PER_LOGIN.naming;
    assert.deepEqual(matchBranch("dev-a/issue-12", n), { issue: 12, login: "dev-a", remake: null });
    assert.deepEqual(matchBranch("dev-a/issue-12-r2", n), { issue: 12, login: "dev-a", remake: 2 });
    assert.deepEqual(matchBranch("Dev9/issue-12/x", n), { issue: 12, login: "Dev9", remake: null });
    for (const ref of [
      "dev-a/issue-12x",
      "dev-a/issue-",
      "dev-a/issue-0",
      "/issue-12",
      "-dev/issue-12",
      "a/b/issue-12",
      "feat/dev-a/issue-12",
      "dev-a/issues-12",
    ]) {
      assert.equal(issueOfBranch(ref, n), null, ref);
    }
  });

  it("形を 2 つ書けば、どちらも読む（先に書いた形が先）", () => {
    const { naming } = parseNaming({ ISSUE_BRANCH: "claude/issue-{issue},{login}/issue-{issue}" });
    assert.deepEqual(matchBranch("claude/issue-3", naming), {
      issue: 3,
      login: null,
      remake: null,
    });
    assert.deepEqual(matchBranch("dev-b/issue-4", naming), {
      issue: 4,
      login: "dev-b",
      remake: null,
    });
  });

  it("安全な整数を超える番号は、Issue に引かない", () => {
    assert.equal(matchBranch("claude/issue-99999999999999999999"), null);
  });

  it("先の形が当たっても番号が無効なら、次の形を試す", () => {
    const { naming, problems } = parseNaming({ ISSUE_BRANCH: "x/{issue},x/0-{issue}" });
    assert.deepEqual(problems, []);
    assert.deepEqual(matchBranch("x/0-5", naming), { issue: 5, login: null, remake: null });
  });
});

describe("branchFor・claimBranch（Routine に渡すブランチの名前。Issue #125）", () => {
  const BOT_AUTHOR = parseNaming({
    ISSUE_BRANCH: "{login}/issue-{issue},claude/issue-{issue}",
    ROUTINE_PR_AUTHOR: "factory-bot[bot]",
  }).naming;

  it("既定は claude/issue-<番号>、人ごとの形は回の持ち主のログイン名を入れる", () => {
    assert.equal(branchFor(7), "claude/issue-7");
    assert.equal(branchFor(7, PER_LOGIN.naming, "dev-a"), "dev-a/issue-7");
    assert.equal(branchFor(7, DEFAULT_NAMING, "dev-a"), "claude/issue-7", "形に {login} が無い");
  });

  it("PR を作るアカウント（bot のことがある）の名前は、ブランチに使わない", () => {
    assert.equal(BOT_AUTHOR.prAuthor, "factory-bot[bot]");
    assert.equal(branchFor(7, BOT_AUTHOR, "dev-a"), "dev-a/issue-7");
    // 持ち主が分からない・bot のときは、{login} を含まない形にする（[bot] を入れて名前を壊さない）
    assert.equal(branchFor(7, BOT_AUTHOR), "claude/issue-7");
    assert.equal(branchFor(7, BOT_AUTHOR, "factory-bot[bot]"), "claude/issue-7");
    // {login} を含まない形が無ければ、既定の形
    assert.equal(branchFor(7, PER_LOGIN.naming, null), "claude/issue-7");
    assert.equal(branchFor(7, PER_LOGIN.naming, "-bad"), "claude/issue-7");
  });

  it("作ったブランチは、持ち主が分からない・bot のときの代わりの形も含め、同じ設定で同じ Issue に引ける", () => {
    const configs = [
      "",
      "{login}/issue-{issue}",
      "{login}/issue-{issue},team/{login}/issue-{issue}",
      "x/{login}/issue-{issue}",
      "feat/issue-{issue}",
      "{login}/issue-{issue},feat/issue-{issue}",
    ];
    for (const ISSUE_BRANCH of configs) {
      const { naming } = parseNaming({ ISSUE_BRANCH, ROUTINE_PR_AUTHOR: "factory-bot[bot]" });
      for (const login of ["dev-a", null, undefined, "factory-bot[bot]", "-bad"]) {
        const name = branchFor(12, naming, login);
        const label = `${ISSUE_BRANCH} ${String(login)} → ${name}`;
        assert.equal(matchBranch(name, naming)?.issue, 12, label);
        assert.equal(issueOfBranch(`${name}-r3`, naming), 12, label);
        assert.match(
          name,
          /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/u,
          `fix.md の確かめに通る: ${label}`,
        );
        assert.doesNotMatch(name, /bot/u, label);
      }
    }
  });

  it("開いている PR があれば、その PR のブランチを返す（直しの回が、今ある PR を探せる）", () => {
    assert.equal(
      claimBranch(12, PER_LOGIN.naming, { pullRef: "dev-b/issue-12-r2", login: "dev-a" }),
      "dev-b/issue-12-r2",
    );
    assert.equal(
      claimBranch(12, DEFAULT_NAMING, { pullRef: "claude/issue-12-add-x", login: "dev-a" }),
      "claude/issue-12-add-x",
    );
    // PR が無ければ、持ち主の形
    assert.equal(claimBranch(12, PER_LOGIN.naming, { login: "dev-a" }), "dev-a/issue-12");
    // 別の Issue の PR・形の合わない名前・手順書の確かめに通らない字（`.` を含む）は使わない
    for (const pullRef of [
      "dev-b/issue-12-v1.2",
      "dev-b/issue-13",
      "feature/x",
      "dev-b/issue-12 x",
      "dev-b/issue-12;rm",
    ]) {
      assert.equal(
        claimBranch(12, PER_LOGIN.naming, { pullRef, login: "dev-a" }),
        "dev-a/issue-12",
        pullRef,
      );
    }
  });
});

describe("claimTools（手順書に渡すツールの名前）", () => {
  const toolsOf = (vars: Parameters<typeof parseNaming>[0]) => claimTools(parseNaming(vars).naming);

  it("CI・レビュー役・列を替えると、手順書に渡る名前も替わる", () => {
    assert.deepEqual(
      toolsOf({
        CI_CHECK_NAMES: "build,test",
        REVIEW_CHECK: "other-review/verdict",
        MERGE_QUEUE_CHECK: "Other Queue",
        MERGE_QUEUE_FAILED_TITLES: "Failed,Removed",
      }),
      {
        ci: ["build", "test"],
        review: { check: "verdict", bot: "other-review[bot]", mention: null, rerun: null },
        queue: { check: "Other Queue", failed_titles: ["Failed", "Removed"] },
      },
    );
  });

  it("REVIEW_MENTION が true で、レビュー役が Pullfrog の合否のときだけ、頼む文を渡す", () => {
    const mentionOf = (vars: Parameters<typeof parseNaming>[0]) => toolsOf(vars).review?.mention;
    assert.equal(mentionOf({ REVIEW_MENTION: "true" }), "@pullfrog review");
    for (const off of [undefined, "", "false", "TRUE", "1"]) {
      assert.equal(mentionOf({ REVIEW_MENTION: off }), null, String(off));
    }
    for (const check of ["other-review/verdict", "pullfrog/other", "other/pullfrog-approval"]) {
      assert.equal(mentionOf({ REVIEW_MENTION: "true", REVIEW_CHECK: check }), null, check);
    }
    assert.equal(toolsOf({ REVIEW_MENTION: "true", REVIEW_CHECK: "none" }).review, null);
  });

  it("レビューを起こし直す文は、REVIEW_MENTION によらず、Pullfrog の合否なら渡す", () => {
    assert.equal(toolsOf({}).review?.rerun, "@pullfrog review");
    assert.equal(toolsOf({ REVIEW_MENTION: "true" }).review?.rerun, "@pullfrog review");
    assert.equal(toolsOf({ REVIEW_CHECK: "pullfrog/other" }).review?.rerun, null);
  });

  it("使わない役は null", () => {
    assert.deepEqual(toolsOf({ REVIEW_CHECK: "none", MERGE_QUEUE_CHECK: "none" }), {
      ci: ["check", "pr-title"],
      review: null,
      queue: null,
    });
  });
});

describe("設定を替えたときの番の出来事", () => {
  const n: Naming = PER_LOGIN.naming;

  it("<ログイン名>/issue-12・-r2 の PR は、Issue 12 の PR として番を動かす", () => {
    for (const ref of ["dev-a/issue-12", "dev-a/issue-12-r2"]) {
      assert.deepEqual(toTurnEvent("pull_request", prPayload("opened", ref), T, {}, n), {
        issue: 12,
        event: { type: "pr-opened", at: T },
      });
    }
    // 既定の設定では、人ごとの形は読まない
    assert.equal(toTurnEvent("pull_request", prPayload("opened", "dev-a/issue-12"), T), null);
  });

  it("fork の PR・形の合わないブランチは、今までどおり番を動かさない", () => {
    const fork = prPayload("opened", "dev-a/issue-12", FORK);
    assert.equal(toTurnEvent("pull_request", fork, T, {}, n), null);
    assert.equal(ignoredReason("pull_request", fork, n), "fork");
    for (const ref of ["dev-a/issue-12x", "feat/dev-a/issue-12", "a/b/issue-12"]) {
      const payload = prPayload("opened", ref);
      assert.equal(toTurnEvent("pull_request", payload, T, {}, n), null, ref);
      assert.equal(ignoredReason("pull_request", payload, n), null, ref);
    }
  });

  it("PR の事実に、ブランチのログイン名と作り直しの回を残す", () => {
    const fact = prFact("pull_request", prPayload("opened", "dev-a/issue-12-r2"), n);
    assert.equal(fact?.kind, "pull");
    assert.equal(fact?.issue, 12);
    assert.equal(fact?.kind === "pull" ? fact.branchLogin : undefined, "dev-a");
    assert.equal(fact?.kind === "pull" ? fact.branchRemake : undefined, 2);
    // 既定の形には、ログイン名の部分が無い
    const plain = prFact("pull_request", prPayload("opened", "claude/issue-12"));
    assert.ok(plain?.kind === "pull" && !("branchLogin" in plain) && !("branchRemake" in plain));
    // fork の PR は Issue を引かず、ログイン名も残さない
    const fork = prFact("pull_request", prPayload("opened", "dev-a/issue-12", FORK), n);
    assert.ok(fork?.kind === "pull" && fork.issue === null && !("branchLogin" in fork));
  });

  it("CI のチェックは、設定の名前のものだけを数える", () => {
    const ref = "dev-a/issue-12";
    assert.deepEqual(
      toTurnEvent("check_run", checkPayload("ci-summary", "failure", ref), T, {}, n),
      { issue: 12, event: { type: "ci-failed", at: T } },
    );
    assert.equal(toTurnEvent("check_run", checkPayload("check", "failure", ref), T, {}, n), null);
  });

  it("Ready の頼みも、同じ設定で PR を Issue に結ぶ", () => {
    const request = { kind: "ready", issue: 12, pr: 30, sha: SHA } as const;
    assert.deepEqual(readyCheck(request, pull("dev-a/issue-12"), n), {
      kind: "go",
      nodeId: "PR_node",
    });
    assert.deepEqual(readyCheck(request, pull("dev-a/issue-12")), { kind: "stale" });
  });
});

describe("既定の設定と .mergify.yml・ci.yml", () => {
  it("元のブランチと PR を作るアカウントが、Mergify の条件と合う（Mergify の設定は変数を読めないので、両方に書く）", () => {
    const mergify = readFileSync(new URL("../../.mergify.yml", import.meta.url), "utf8");
    assert.ok(mergify.includes(`base=${DEFAULT_NAMING.baseBranch}`));
    assert.ok(mergify.includes(`author=${DEFAULT_NAMING.prAuthor}`));
  });

  it("CI の push の対象が、既定の元のブランチ（.github/workflows/ci.yml。土台の commit にも CI を流す）", () => {
    const ci = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
    const branches = ci.match(/^ {2}push:\n {4}branches: \[([^\]\n]*)\]$/mu);
    assert.ok(branches, "on.push.branches が 1 行の配列で書かれている");
    assert.deepEqual(
      branches[1].split(",").map((x) => x.trim()),
      [DEFAULT_NAMING.baseBranch],
    );
  });
});
