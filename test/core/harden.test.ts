/**
 * 試しの前の手当て。B: 他人が番を動かせない・G: 直す仕事が PR を探す形と実装の PR が Issue に結ぶ形・
 * D: 書き込みの結果を残す・H: 番の出来事にしていなかったもの（閉じた PR・取り消しのチェック）・
 * I: 番人のパスに当たる係の PR は持ち主の Approve を待つ。
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  GITHUB_SYNC_MAX_ATTEMPTS,
  graphqlError,
  MAX_GRAPHQL_MESSAGE,
  readyCheck,
  writeResult,
} from "../../src/dispatch/core/dispatch.ts";
import {
  PULLFROG_APP_SLUG,
  PULLFROG_CHECK_NAME,
  PULLFROG_REVIEWER,
  ROUTINE_PR_AUTHOR,
} from "../../src/flow/core/rules.ts";
import {
  githubEventTime,
  issueOfBranch,
  ownPull,
  toTurnEvent,
} from "../../src/github/core/github.ts";
import { pullShape, read as readShape } from "../../src/github/core/schema.ts";
import { branchFor } from "../../src/repository/core/naming.ts";

const T = Date.UTC(2026, 11, 15, 1, 0, 0);
const A = "a".repeat(40);
const B = "b".repeat(40);
const REPO = { id: 1, full_name: "owner/repo" };
const FORK = { id: 2, full_name: "stranger/repo" };
const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const isOwnPull = (pull: unknown): boolean => ownPull(readShape(pullShape, pull));

const pullRequest = (action: string, o: { merged?: boolean; headRepo?: unknown } = {}) => ({
  action,
  pull_request: {
    number: 30,
    merged: o.merged ?? false,
    head: { ref: "claude/issue-7", sha: A, repo: o.headRepo === undefined ? REPO : o.headRepo },
    base: { ref: "probe/setup", repo: REPO },
  },
});
const checkRun = (
  conclusion: string,
  o: { name?: string; slug?: string; headRepo?: unknown; prHead?: string } = {},
) => ({
  action: "completed",
  check_run: {
    name: o.name ?? "check",
    conclusion,
    head_sha: A,
    app: { slug: o.slug ?? "github-actions" },
    pull_requests: [
      {
        number: 30,
        head: {
          ref: "claude/issue-7",
          sha: o.prHead ?? A,
          repo: o.headRepo === undefined ? { id: 1 } : o.headRepo,
        },
        base: { ref: "probe/setup", repo: { id: 1 } },
      },
    ],
  },
});
const review = (
  o: { association?: string; login?: string; commit?: string | null; headRepo?: unknown } = {},
) => ({
  action: "submitted",
  review: {
    state: "changes_requested",
    author_association: o.association ?? "OWNER",
    user: { login: o.login ?? "maintainer" },
    ...(o.commit === null ? {} : { commit_id: o.commit ?? A }),
  },
  pull_request: {
    number: 30,
    head: { ref: "claude/issue-7", sha: A, repo: o.headRepo === undefined ? REPO : o.headRepo },
    base: { ref: "probe/setup", repo: REPO },
  },
});

describe("B. fork から出た PR は、番の出来事にしない", () => {
  it("ownPull: 頭と元のリポジトリが同じときだけ true。読めない・消えた fork は false", () => {
    assert.equal(isOwnPull({ head: { repo: REPO }, base: { repo: REPO } }), true);
    assert.equal(
      isOwnPull({ head: { repo: { full_name: "Owner/Repo" } }, base: { repo: REPO } }),
      true,
      "名前の大文字と小文字は区別しない",
    );
    assert.equal(isOwnPull({ head: { repo: { id: 1 } }, base: { repo: { id: 1 } } }), true);
    assert.equal(isOwnPull({ head: { repo: FORK }, base: { repo: REPO } }), false);
    assert.equal(isOwnPull({ head: { repo: { id: 2 } }, base: { repo: { id: 1 } } }), false);
    assert.equal(isOwnPull({ head: { repo: null }, base: { repo: REPO } }), false);
    assert.equal(isOwnPull({ head: { ref: "claude/issue-7" } }), false);
    assert.equal(isOwnPull(null), false);
  });

  it("PR を開いた・Ready にした・マージした・閉じた: fork の PR なら null", () => {
    for (const action of ["opened", "ready_for_review", "closed"]) {
      assert.notEqual(toTurnEvent("pull_request", pullRequest(action), T), null, action);
      assert.equal(toTurnEvent("pull_request", pullRequest(action, { headRepo: FORK }), T), null);
      assert.equal(toTurnEvent("pull_request", pullRequest(action, { headRepo: null }), T), null);
    }
    const merged = pullRequest("closed", { merged: true, headRepo: FORK });
    assert.equal(toTurnEvent("pull_request", merged, T), null);
  });

  it("チェック: fork の PR に付いたものは数えない（同じ名前・同じ App でも）", () => {
    for (const conclusion of ["success", "failure"]) {
      const fork = checkRun(conclusion, { headRepo: { id: 2 } });
      assert.equal(toTurnEvent("check_run", fork, T), null, conclusion);
      const forged = checkRun(conclusion, {
        name: PULLFROG_CHECK_NAME,
        slug: PULLFROG_APP_SLUG,
        headRepo: { id: 2 },
      });
      assert.equal(toTurnEvent("check_run", forged, T), null, conclusion);
    }
  });

  it("Ready にする頼み: PR が fork から出たものなら古い頼み（Ready にしない）", () => {
    const request = { kind: "ready", issue: 7, pr: 30, sha: A } as const;
    const pull = (headRepo: unknown) => ({
      state: "open",
      draft: true,
      node_id: "PR_node",
      head: { ref: "claude/issue-7", sha: A, repo: headRepo },
      base: { repo: REPO },
    });
    assert.equal(readyCheck(request, pull(REPO)).kind, "go");
    assert.deepEqual(readyCheck(request, pull(FORK)), { kind: "stale" });
  });
});

describe("B. 変更を求めるレビューは、書き込みの権限のある人と Pullfrog のもので、PR の頭へのものだけ", () => {
  const changes = { issue: 7, event: { type: "review-changes", at: T } };

  it("OWNER・MEMBER・COLLABORATOR のレビューは数える", () => {
    for (const association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
      assert.deepEqual(toTurnEvent("pull_request_review", review({ association }), T), changes);
    }
  });

  it("外の人（CONTRIBUTOR・FIRST_TIME_CONTRIBUTOR・NONE など）のレビューは数えない", () => {
    for (const association of ["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "NONE"]) {
      assert.equal(toTurnEvent("pull_request_review", review({ association }), T), null);
    }
    const noAssociation = review();
    delete (noAssociation.review as Record<string, unknown>).author_association;
    assert.equal(toTurnEvent("pull_request_review", noAssociation, T), null);
  });

  it("Pullfrog のレビューは、関わりが NONE でも数える。名前を似せた人は数えない", () => {
    const pullfrog = review({ association: "NONE", login: PULLFROG_REVIEWER });
    assert.deepEqual(toTurnEvent("pull_request_review", pullfrog, T), changes);
    for (const login of ["pullfrog", "pullfrog-bot", "pullfrog[bot]x"]) {
      assert.equal(
        toTurnEvent("pull_request_review", review({ association: "NONE", login }), T),
        null,
      );
    }
  });

  it("レビューの対象の commit が PR の頭でなければ（古い commit へのレビュー）、数えない", () => {
    assert.equal(toTurnEvent("pull_request_review", review({ commit: B }), T), null);
    assert.equal(toTurnEvent("pull_request_review", review({ commit: null }), T), null);
  });

  it("fork から出た PR へのレビューは、書き手が OWNER でも数えない", () => {
    assert.equal(toTurnEvent("pull_request_review", review({ headRepo: FORK }), T), null);
  });
});

describe("G. 直す仕事が PR を探す形（docs/jobs/fix.md）", () => {
  const fix = read("docs/jobs/fix.md");

  it("前の一致（startswith）で探さず、fork の PR を選ばない", () => {
    assert.doesNotMatch(fix, /startswith/u);
    assert.match(fix, /select\(\.head\.repo\.full_name == \.base\.repo\.full_name\)/u);
  });

  it("手順の正規表現は、Worker（issueOfBranch）と同じ PR を選ぶ", () => {
    const pattern = /test\("\^" \+ env\.BRANCH \+ "(\([^"]+\))"\)/u.exec(fix);
    assert.ok(pattern, "手順に正規表現がある");
    const refs = [
      "claude/issue-1",
      "claude/issue-1-x",
      "claude/issue-1/y",
      "claude/issue-12",
      "claude/issue-10-x",
      "claude/issue-1x",
      "claude/issue-1-r2",
      "claude/issue-12-r2",
      "feat/claude/issue-1",
    ];
    const patternFor = (issue: number): RegExp =>
      new RegExp(`^${branchFor(issue)}${pattern[1]}`, "u");
    for (const issue of [1, 12]) {
      // BRANCH は /claim の答えの branch（既定の設定では claude/issue-<番号>）
      const branchPattern = patternFor(issue);
      for (const ref of refs) {
        assert.equal(branchPattern.test(ref), issueOfBranch(ref) === issue, `${issue} ${ref}`);
      }
    }
  });

  it("$BRANCH・$ISSUE をどこで置くかを書いている（/claim の答え・回の進め方の「値を置く」）", () => {
    assert.match(fix, /`\/claim` の答えの `branch`/u);
    assert.match(fix, /BRANCH=<branch の値>/u);
    assert.match(fix, /`\$ISSUE` は、回の進め方/u);
    assert.match(read("docs/jobs/start.md"), /^ISSUE=\$\(jq -r \.issue/mu);
  });
});

describe("G. 実装の PR が Issue に結ぶ形（docs/jobs/implement.md・fix.md。Issue #239）", () => {
  const implement = read("docs/jobs/implement.md");
  const fix = read("docs/jobs/fix.md");

  it("終わりの条件をすべて満たしたら Closes、一部だけなら Refs と残りを本文に書く", () => {
    assert.match(implement, /すべて\*{0,2}満たしたときは、`Closes #<issue>` と書きます/u);
    assert.match(
      implement,
      /一部だけ\*{0,2}のときは、`Refs #<issue>` と書き、残り（満たしていない条件）を本文に書きます/u,
    );
  });

  it("迷ったら Refs にする（閉じる側に倒さない）", () => {
    assert.match(implement, /迷ったら `Refs` にします/u);
  });

  it("直しの回で本文を変えるときも、結び方を崩さず、範囲が変われば合わせる", () => {
    assert.match(fix, /`Closes #<issue>`・`Refs #<issue>`/u);
    assert.match(fix, /本文の結び方も合わせます/u);
  });
});

describe("D. 書き込みの結果を残す（core）", () => {
  it("GraphQL の誤り: 最初の誤りの type と、message の先頭 200 文字", () => {
    assert.equal(graphqlError({ data: { x: 1 } }), null);
    assert.equal(graphqlError({ errors: [] }), null);
    assert.equal(graphqlError(null), null);
    assert.deepEqual(
      graphqlError({ errors: [{ type: "FORBIDDEN", message: "no" }, { type: "OTHER" }] }),
      { type: "FORBIDDEN", message: "no" },
    );
    assert.deepEqual(graphqlError({ errors: ["x"] }), { type: null, message: null });
    assert.deepEqual(graphqlError({ errors: [{ type: "", message: 1 }] }), {
      type: null,
      message: null,
    });
    assert.equal(graphqlError({ errors: "x" }), null);
    const long = graphqlError({ errors: [{ message: "x".repeat(500) }] });
    assert.equal(long?.type, null);
    assert.equal(long?.message?.length, MAX_GRAPHQL_MESSAGE);
    assert.equal(MAX_GRAPHQL_MESSAGE, 200);
  });

  it("結果の決め方: fatal はあきらめた、受け直しは上限の回数であきらめた、ok は書く前に分かったこと", () => {
    assert.equal(writeResult({ kind: "fatal" }, "written", 1), "gave-up");
    assert.equal(writeResult({ kind: "retry", delaySeconds: 30 }, "written", 1), "retry");
    assert.equal(
      writeResult({ kind: "retry", delaySeconds: 30 }, "written", GITHUB_SYNC_MAX_ATTEMPTS),
      "gave-up",
    );
    assert.equal(writeResult({ kind: "ok" }, "written", 1), "written");
    assert.equal(writeResult({ kind: "ok" }, "unchanged", 1), "unchanged");
    assert.equal(writeResult({ kind: "ok" }, "stale", 1), "stale");
  });

  it("受け直しの上限は、wrangler.jsonc の写しのキューの max_retries と同じ", () => {
    const wrangler = read("wrangler.jsonc");
    const match = /"queue": "routines-metrics-github-sync", "max_retries": (\d+)/u.exec(wrangler);
    assert.ok(match);
    assert.equal(Number(match[1]), GITHUB_SYNC_MAX_ATTEMPTS);
  });
});

describe("H. マージせずに閉じた PR・取り消しや承認待ちのチェック", () => {
  it("マージせずに閉じた → pr-closed（時刻は closed_at）", () => {
    const closed = pullRequest("closed");
    assert.deepEqual(toTurnEvent("pull_request", closed, T), {
      issue: 7,
      event: { type: "pr-closed", at: T },
    });
    const at = (o: Record<string, unknown>) => ({
      ...closed,
      pull_request: { ...closed.pull_request, ...o },
    });
    const closedAt = new Date(T + 5000).toISOString();
    const updatedAt = new Date(T + 9000).toISOString();
    assert.equal(
      githubEventTime("pull_request", at({ closed_at: closedAt, updated_at: updatedAt })),
      T + 5000,
    );
    assert.equal(githubEventTime("pull_request", at({ updated_at: updatedAt })), T + 9000);
  });

  it("CI・Pullfrog の合否が cancelled か action_required → check-halted。neutral・skipped は直さない", () => {
    const pullfrog = { name: PULLFROG_CHECK_NAME, slug: PULLFROG_APP_SLUG };
    for (const conclusion of ["cancelled", "action_required"]) {
      for (const o of [{}, pullfrog]) {
        assert.deepEqual(toTurnEvent("check_run", checkRun(conclusion, o), T), {
          issue: 7,
          event: { type: "check-halted", at: T },
        });
      }
      // 古い commit・数えないチェックの取り消しは、直さない
      assert.equal(toTurnEvent("check_run", checkRun(conclusion, { prHead: B }), T), null);
      assert.equal(toTurnEvent("check_run", checkRun(conclusion, { name: "lint" }), T), null);
    }
    for (const conclusion of ["neutral", "skipped", "stale"]) {
      assert.equal(toTurnEvent("check_run", checkRun(conclusion), T), null, conclusion);
    }
  });
});

/**
 * `.github/CODEOWNERS` のパスを、grep -E の正規表現にする（ディレクトリは前方一致・ファイルは全体の一致）。
 * パスはリポジトリの根から書き（先頭の `/`）、持ち主だけを Code Owner にする形だけを読む
 */
function codeOwnersPattern(source: string, owner: string): string {
  const paths = source
    .split("\n")
    .filter((l) => l.trim() !== "" && !l.startsWith("#"))
    .map((l) => {
      const [path, ...owners] = l.trim().split(/\s+/u);
      assert.ok(path.startsWith("/"), `根から書く: ${l}`);
      assert.deepEqual(owners, [`@${owner}`], `Code Owner は持ち主だけ: ${l}`);
      return path.slice(1);
    });
  assert.ok(paths.length > 0, "CODEOWNERS にパスがある");
  const alternatives = paths.map(
    (p) => p.replaceAll(".", String.raw`\.`) + (p.endsWith("/") ? "" : "$"),
  );
  return `^(${alternatives.join("|")})`;
}

describe("I. 番人のパスに当たる係の PR は、持ち主の Approve を待つ（.github/CODEOWNERS・owner-approval.yml）", () => {
  const owners = read(".github/CODEOWNERS");
  const workflow = read(".github/workflows/owner-approval.yml");

  it("CODEOWNERS の正規表現は、番人のパスに当たり、ほかのパスに当たらない", () => {
    const pattern = new RegExp(codeOwnersPattern(owners, "namu112358"), "u");
    const guarded = [
      ".trunk/trunk.yaml",
      ".github/CODEOWNERS",
      ".github/rulesets/main-checks.json",
      ".github/workflows/ci.yml",
      ".claude/hooks/owner-guard.mjs",
      "docs/jobs/implement.md",
      "src/flow/core/rules.ts",
      "wrangler.jsonc",
      "package.json",
      "scripts/check-pr-title.ts",
    ];
    const free = [
      "migrations/0033_repositories.sql",
      "pnpm-lock.yaml",
      "src/flow/core/rules.test.ts",
      "src/director/plan.ts",
      "docs/design/routines.md",
      "x.trunk/trunk.yaml",
      "wrangler.jsonc.bak",
    ];
    for (const path of guarded) assert.match(path, pattern, path);
    for (const path of free) assert.doesNotMatch(path, pattern, path);
  });

  it("CODEOWNERS のパスは、どれもリポジトリにある", () => {
    const paths = owners
      .split("\n")
      .filter((l) => l.startsWith("/"))
      .map((l) => l.split(" ")[0].slice(1));
    for (const path of paths) {
      assert.ok(existsSync(new URL(`../../${path}`, import.meta.url)), path);
    }
  });

  it("ワークフローは、係の bot の PR だけを、CODEOWNERS と同じ正規表現で確かめる", () => {
    const guarded = /\n {10}GUARDED: '(.+)'\n/u.exec(workflow);
    assert.ok(guarded, "GUARDED がある");
    assert.equal(guarded[1], codeOwnersPattern(owners, "namu112358"));
    assert.ok(
      workflow.includes(
        `\n        if: github.event.pull_request.user.login == '${ROUTINE_PR_AUTHOR}'\n`,
      ),
      "作者の条件",
    );
  });

  it("main の定義で、PR の頭が替わったときに確かめる（PR のコードを読まず、読むだけの権限で、秘密の値は使わない）", () => {
    assert.match(
      workflow,
      /\non:\n {2}pull_request_target:\n {4}types: \[opened, synchronize, reopened, ready_for_review\]\n\n/u,
    );
    assert.doesNotMatch(workflow, /\n {2}pull_request(_review)?:/u);
    assert.match(workflow, /\npermissions: \{\}\n/u);
    assert.match(workflow, /\n {4}permissions:\n {6}pull-requests: read\n {4}steps:/u);
    assert.doesNotMatch(workflow, /secrets\./u);
    assert.doesNotMatch(workflow, /actions\/checkout/u);
    assert.doesNotMatch(workflow, /head\.ref|head\.repo/u);
    assert.doesNotMatch(workflow, /cancel-in-progress/u);
  });

  it("持ち主のレビューでは、合否を付けずに owner-approval を流し直すだけ", () => {
    const rerun = read(".github/workflows/owner-approval-rerun.yml");
    assert.match(
      rerun,
      /\non:\n {2}pull_request_review:\n {4}types: \[submitted, dismissed\]\n\n/u,
    );
    assert.match(rerun, /\n {4}name: owner-approval-rerun\n/u);
    assert.ok(
      rerun.includes(
        `\n      github.event.pull_request.user.login == '${ROUTINE_PR_AUTHOR}' &&\n      github.event.review.user.login == github.repository_owner\n`,
      ),
      "作者とレビューの書き手の条件",
    );
    assert.match(rerun, /\npermissions: \{\}\n/u);
    assert.match(rerun, /\n {4}permissions:\n {6}actions: write\n {6}checks: read\n {4}steps:/u);
    assert.match(rerun, /check_name=owner-approval&app_id=15368&/u);
    assert.match(rerun, /-X POST "repos\/\$REPO\/actions\/jobs\/\$id\/rerun"/u);
    assert.doesNotMatch(rerun, /secrets\./u);
    assert.doesNotMatch(rerun, /actions\/checkout/u);
  });

  it("pull_request_target で流すのは owner-approval.yml だけ（zizmor の除外もこのファイルだけ）", () => {
    const dir = new URL("../../.github/workflows/", import.meta.url);
    const targets = readdirSync(dir).filter((f) =>
      readFileSync(new URL(f, dir), "utf8").includes("pull_request_target"),
    );
    assert.deepEqual(targets, ["owner-approval.yml"]);
    assert.match(
      read(".github/zizmor.yml"),
      /\n {2}dangerous-triggers:\n {4}ignore:\n {6}- owner-approval\.yml\n/u,
    );
  });
});
