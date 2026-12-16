/**
 * 試しの前の手当て（Issue #62）。A: Mergify の門・B: 他人が番を動かせない・G: 直す仕事が PR を探す形・
 * D: 書き込みの結果を残す・H: 番の出来事にしていなかったもの（閉じた PR・取り消しのチェック）。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  GITHUB_SYNC_MAX_ATTEMPTS,
  graphqlError,
  MAX_GRAPHQL_MESSAGE,
  readyCheck,
  writeResult,
} from "../../src/core/dispatch.ts";
import { githubEventTime, isOwnPull, issueOfBranch, toTurnEvent } from "../../src/core/github.ts";
import { isOrdered } from "../../src/core/order.ts";
import { branchFor } from "../../src/core/naming.ts";
import { parsePulls } from "../../src/core/reconcile.ts";
import {
  CI_CHECK_NAMES,
  PULLFROG_APP_SLUG,
  PULLFROG_CHECK_NAME,
  PULLFROG_REVIEWER,
  ROUTINE_PR_AUTHOR,
} from "../../src/core/rules.ts";
import { statusAction } from "../../src/core/step.ts";
import { decide } from "../../src/core/turn.ts";
import type { IssueState } from "../../src/core/types.ts";

import { parseYaml, readMergify, type MergifyConfig } from "./mergify.ts";
import { stateOf, view, type StateInput } from "./states.ts";

const T = Date.UTC(2026, 11, 15, 1, 0, 0);
const A = "a".repeat(40);
const B = "b".repeat(40);
const REPO = { id: 1, full_name: "owner/repo" };
const FORK = { id: 2, full_name: "stranger/repo" };
const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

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

const state = (o: StateInput = {}): IssueState => stateOf(7, o);
const outside = (o: StateInput = {}) =>
  state({ turn: "outside", run: 1, deadline: T + 30 * 60_000, ...o });
const NEEDS_HUMAN = statusAction(7, "needs:help");

/** CI のチェック（check）を付ける App（GitHub Actions）の slug */
const CI_APP_SLUG = "github-actions";

/** .mergify.yml の門の条件をすべて確かめる（1 つでも欠ければ投げる） */
function checkGates(c: MergifyConfig): void {
  const sections = {
    protect: c.protection.if,
    auto: c.autoMerge,
    queue: c.queue.queue,
    merge: c.queue.merge,
  };
  assert.deepEqual(
    c.top.toSorted(),
    ["merge_protections", "merge_protections_settings", "queue_rules"],
    "一番上の鍵",
  );
  assert.equal(c.protectionCount, 1, "merge_protections の規則は 1 つ");
  assert.equal(c.queueCount, 1, "列は 1 つ");
  assert.equal(c.queue.mergeMethod, "squash");
  // 作った人と、このリポジトリのブランチ（fork を除く）は、どの区画にも 1 つずつ
  for (const [name, conditions] of Object.entries(sections)) {
    const authors = conditions.filter((x) => /^-?author\b/.test(x));
    assert.deepEqual(authors, [`author=${ROUTINE_PR_AUTHOR}`], `${name}: 作った人`);
    const repos = conditions.filter((x) => x.startsWith("head-repo-full-name"));
    assert.equal(repos.length, 1, `${name}: リポジトリ`);
    assert.match(repos[0], /^head-repo-full-name=[\w.-]+\/[\w.-]+$/, name);
  }
  const repos = new Set(
    Object.values(sections)
      .flat()
      .filter((x) => x.startsWith("head-repo-")),
  );
  assert.equal(repos.size, 1, "リポジトリの名前は 1 つ");
  // 規則の対象・自分で列に入れる・列に入れる: 元のブランチ・係のブランチの名前（列に入れる 2 つは draft を除く）
  for (const name of ["protect", "auto", "queue"] as const) {
    for (const gate of ["base=probe/setup", "head~=^claude/issue-"]) {
      assert.ok(sections[name].includes(gate), `${name}: ${gate}`);
    }
  }
  for (const name of ["auto", "queue"] as const) assert.ok(sections[name].includes("-draft"), name);
  assert.ok(c.queue.queue.includes("#changes-requested-reviews-by=0"), "変更を求めるレビューが 0");
  // チェックは、付けた App まで縛る（列に入れる・マージする）
  const checks = [
    ...CI_CHECK_NAMES.map((name) => `check-success=@${CI_APP_SLUG}/${name}`),
    `check-success=@${PULLFROG_APP_SLUG}/${PULLFROG_CHECK_NAME}`,
  ].toSorted();
  const checked = { queue: c.queue.queue, merge: c.queue.merge, success: c.protection.success };
  for (const [name, conditions] of Object.entries(checked)) {
    const found = conditions.filter((x) => x.startsWith("check-")).toSorted();
    assert.deepEqual(found, checks, `${name}: チェック`);
  }
}

describe("A. Mergify の門を縛る（.mergify.yml）", () => {
  const source = read(".mergify.yml");

  it("規則（merge_protections）・自分で列に入れる（auto_merge_conditions）・列に入れる・マージする条件に、門がすべてそろう", () => {
    checkGates(readMergify(source));
  });

  it("pull_request_rules の queue の動作は使わない（列に入らなかった形。Issue #76）", () => {
    assert.doesNotMatch(source, /^pull_request_rules:/m);
  });

  it("どの条件の行を 1 つ消しても、確かめが落ちる", () => {
    const lines = source.split("\n");
    const conditions = lines.flatMap((l, i) => (/^\s+- (?!name:)/.test(l) ? [i] : []));
    assert.ok(conditions.length >= 23, "条件の行を数えている");
    for (const at of conditions) {
      const cut = lines.filter((_, i) => i !== at).join("\n");
      assert.throws(() => checkGates(readMergify(cut)), assert.AssertionError, lines[at]);
    }
  });

  it("App で縛らないチェック・別のリポジトリ・別の作った人に書き換えると、確かめが落ちる", () => {
    const swaps: [string, string][] = [
      [`@${PULLFROG_APP_SLUG}/${PULLFROG_CHECK_NAME}`, PULLFROG_CHECK_NAME],
      [`@${CI_APP_SLUG}/check`, "check"],
      [`author=${ROUTINE_PR_AUTHOR}`, "author=someone-else"],
      ["head-repo-full-name=", "head-repo-full-name=stranger/"],
    ];
    for (const [from, to] of swaps) {
      const at = source.lastIndexOf(from);
      const cut = source.slice(0, at) + to + source.slice(at + from.length);
      assert.throws(() => checkGates(readMergify(cut)), assert.AssertionError, from);
    }
  });

  it("読み手は、読めない形を投げる（流れの形・タブ・字下げの崩れ・同じ鍵・区画が無い）", () => {
    assert.throws(() => parseYaml("a: [b, c]"));
    assert.throws(() => parseYaml("a:\n\t- b"));
    assert.throws(() => parseYaml("a:\n  - b\n - c"));
    assert.throws(() => parseYaml("a: b\na: c"));
    assert.throws(() => readMergify("queue_rules:\n  - name: default\n"));
    assert.deepEqual(parseYaml('a:\n  - b\n  - "#c"\nd:\n  - e: f\n    g:\n      - h'), {
      a: ["b", "#c"],
      d: [{ e: "f", g: ["h"] }],
    });
  });
});

describe("B. fork から出た PR は、番の出来事にしない", () => {
  it("isOwnPull: 頭と元のリポジトリが同じときだけ true。読めない・消えた fork は false", () => {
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

  it("毎時の突き合わせも、fork の PR を Issue の PR として読まない", () => {
    const pull = (headRepo: unknown) => ({
      number: 30,
      state: "open",
      head: { ref: "claude/issue-7", sha: A, repo: headRepo },
      base: { repo: REPO },
    });
    assert.equal(parsePulls([pull(REPO)]).length, 1);
    assert.deepEqual(parsePulls([pull(FORK)]), []);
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
    assert.doesNotMatch(fix, /startswith/);
    assert.match(fix, /select\(\.head\.repo\.full_name == \.base\.repo\.full_name\)/);
  });

  it("手順の正規表現は、Worker（issueOfBranch）と同じ PR を選ぶ", () => {
    const pattern = /test\("\^" \+ env\.BRANCH \+ "(\([^"]+\))"\)/.exec(fix);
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
    for (const issue of [1, 12]) {
      // BRANCH は /claim の答えの branch（既定の設定では claude/issue-<番号>）
      const docs: RegExp = new RegExp(`^${branchFor(issue)}${pattern[1]}`);
      for (const ref of refs) {
        assert.equal(docs.test(ref), issueOfBranch(ref) === issue, `${issue} ${ref}`);
      }
    }
  });

  it("$BRANCH・$ISSUE をどこで置くかを書いている（/claim の答え・指示文の手順 1）", () => {
    assert.match(fix, /`\/claim` の答えの `branch`/);
    assert.match(fix, /BRANCH=<branch の値>/);
    assert.match(fix, /`\$ISSUE` は、指示文/);
    assert.match(read("docs/routine-prompt.md"), /ISSUE=<issue の値>/);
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
    const match = /"queue": "routines-metrics-github-sync", "max_retries": (\d+)/.exec(wrangler);
    assert.ok(match);
    assert.equal(Number(match[1]), GITHUB_SYNC_MAX_ATTEMPTS);
  });

  it("あきらめた Ready の知らせ: マージ待ちで、頼んだ commit が今のものなら、人の番にして status:needs-human を写す", () => {
    const passed = outside({ passed: true, ciSha: A, reviewSha: A });
    const step = decide(passed, { type: "ready-failed", sha: A, at: T });
    assert.equal(step.accepted, true);
    assert.deepEqual(
      { turn: step.state.turn, deadline: step.state.deadline, passed: view(step.state).passed },
      { turn: "human", deadline: null, passed: false },
    );
    assert.deepEqual(step.actions, [NEEDS_HUMAN]);
  });

  it("あきらめた Ready の知らせが古い（別の commit・マージ待ちでない・外の番でない）なら、何もしない", () => {
    const passed = outside({ passed: true, ciSha: A, reviewSha: A });
    assert.equal(decide(passed, { type: "ready-failed", sha: B, at: T }).accepted, false);
    assert.equal(decide(outside(), { type: "ready-failed", sha: A, at: T }).accepted, false);
    const human = state({ turn: "human" });
    assert.equal(decide(human, { type: "ready-failed", sha: A, at: T }).accepted, false);
    assert.equal(isOrdered({ type: "ready-failed", sha: A, at: T }), false, "順の決まりの外");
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

  it("外の番で PR が閉じた → 人の番にして status:needs-human（レビューの起こし直しを起動しない）", () => {
    for (const o of [{}, { passed: true, ciSha: A, reviewSha: A }]) {
      const step = decide(outside(o), { type: "pr-closed", at: T });
      assert.equal(step.state.turn, "human");
      assert.equal(step.state.deadline, null, "外の番の期限（起こし直し）を消す");
      assert.deepEqual(step.actions, [NEEDS_HUMAN]);
    }
  });

  it("直しの AI の番で PR が閉じた → 人の番（直す PR が無い）", () => {
    const fixing = state({ turn: "ai", work: "fix", run: 2, claimed: true, deadline: T });
    const step = decide(fixing, { type: "pr-closed", at: T });
    assert.equal(step.state.turn, "human");
    assert.deepEqual(step.actions, [NEEDS_HUMAN]);
  });

  it("実装・整えの AI の番・待ち・人の番では、PR が閉じても何もしない", () => {
    for (const s of [
      state({ turn: "ai", work: "implement", run: 1, claimed: true, deadline: T }),
      state({ turn: "ai", work: "refine", run: 1, deadline: T }),
      state({ turn: "waiting", waitingSince: T }),
      state({ turn: "human" }),
    ]) {
      assert.equal(decide(s, { type: "pr-closed", at: T }).accepted, false, s.turn);
    }
  });

  it("外の番でチェックが止まった → 人の番にして status:needs-human。直しの AI の番では何もしない", () => {
    const step = decide(outside(), { type: "check-halted", at: T });
    assert.equal(step.state.turn, "human");
    assert.deepEqual(step.actions, [NEEDS_HUMAN]);
    const fixing = state({ turn: "ai", work: "fix", run: 2, claimed: true, deadline: T });
    assert.equal(decide(fixing, { type: "check-halted", at: T }).accepted, false);
  });
});
