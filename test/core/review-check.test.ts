/**
 * レビュー役の設定（REVIEW_CHECK）。合否のチェックを替える・使わない・書き損じは既定に戻す。値はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { plan } from "../../src/director/core/plan.ts";
import { ignoredReason, toTurnEvent } from "../../src/github/core/github.ts";
import {
  needsConflictRead,
  observe,
  readChangesRequested,
  readChecks,
  readsCheck,
  reviewersToAsk,
} from "../../src/github/core/observe.ts";
import { DEFAULT_NAMING, parseNaming } from "../../src/repository/core/naming.ts";
import { HOUR, MIN, observed, pull, run, T0, WORKING } from "./support/plan-fixtures.ts";

const OTHER = parseNaming({ REVIEW_CHECK: "review-app/team/verdict" }).naming;
const NONE = parseNaming({ REVIEW_CHECK: "none" }).naming;

const checkRun = (name: string, slug: string, conclusion: string | null = "success") => ({
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  app: { slug },
});
const CI = checkRun("check", "github-actions");
const TITLE = checkRun("pr-title", "github-actions");
const PULLFROG = checkRun("pullfrog-approval", "pullfrog");
const VERDICT = checkRun("team/verdict", "review-app");

describe("REVIEW_CHECK を読む", () => {
  it("無い・空なら Pullfrog。<slug>/<名前> は最初の / で分け、none は使わない", () => {
    const pullfrog = { name: "pullfrog-approval", appSlug: "pullfrog" };
    assert.deepEqual(DEFAULT_NAMING.reviewCheck, pullfrog);
    assert.deepEqual(parseNaming({ REVIEW_CHECK: " " }).naming.reviewCheck, pullfrog);
    assert.deepEqual(OTHER.reviewCheck, { name: "team/verdict", appSlug: "review-app" });
    assert.equal(NONE.reviewCheck, null);
  });

  it("書き損じは、レビューを飛ばさずに既定にし、理由を残す", () => {
    for (const bad of [
      "None",
      "nones",
      "pullfrog",
      "/verdict",
      "review-app/",
      "Review App/verdict",
    ]) {
      const { naming, problems } = parseNaming({ REVIEW_CHECK: bad });
      assert.deepEqual(naming.reviewCheck, DEFAULT_NAMING.reviewCheck, bad);
      assert.equal(problems.length, 1, bad);
    }
  });
});

describe("別のレビュー役", () => {
  it("設定の App が付けたチェックだけを合否に読む", () => {
    const review = (...runs: unknown[]) => readChecks({ check_runs: [CI, ...runs] }, OTHER).review;
    assert.equal(review(VERDICT).state, "success");
    assert.equal(review(checkRun("team/verdict", "review-app", "failure")).state, "failure");
    assert.equal(review(checkRun("team/verdict", "someone-else")).state, "none");
    assert.equal(review(PULLFROG).state, "none");
    assert.ok(readsCheck({ name: "team/verdict", appSlug: "review-app" }, OTHER));
    assert.ok(!readsCheck({ name: "pullfrog-approval", appSlug: "pullfrog" }, OTHER));
  });

  it("「変更を求める」を権限に依らず数えるのは、設定の App の bot だけ", () => {
    const by = (login: string) => ({
      user: { login },
      state: "CHANGES_REQUESTED",
      submitted_at: "2026-12-16T00:00:00Z",
      commit_id: "head",
      author_association: "NONE",
    });
    const both = [by("review-app[bot]"), by("pullfrog[bot]")];
    assert.notEqual(readChangesRequested([both[0]], "head", new Set(), OTHER), null);
    assert.equal(readChangesRequested([both[1]], "head", new Set(), OTHER), null);
    assert.deepEqual(reviewersToAsk(both, "head", OTHER), ["pullfrog[bot]"]);
    assert.deepEqual(reviewersToAsk(both, "head"), ["review-app[bot]"]);
  });

  it("出来事も同じ設定で読む（ほかの App が付けた同じ名前は wrong-app）", () => {
    const repo = { id: 1 };
    const completed = (name: string, slug: string) => ({
      action: "completed",
      check_run: {
        ...checkRun(name, slug, "failure"),
        head_sha: "a1",
        pull_requests: [
          { number: 20, head: { ref: "claude/issue-7", sha: "a1", repo }, base: { repo } },
        ],
      },
    });
    const verdict = completed("team/verdict", "review-app");
    assert.equal(toTurnEvent("check_run", verdict, T0, {}, OTHER)?.event.type, "review-changes");
    assert.equal(toTurnEvent("check_run", verdict, T0), null);
    const forged = completed("team/verdict", "someone-else");
    assert.equal(ignoredReason("check_run", forged, OTHER), "wrong-app");
    const pullfrog = completed("pullfrog-approval", "pullfrog");
    assert.equal(toTurnEvent("check_run", pullfrog, T0, {}, NONE), null);
    assert.equal(ignoredReason("check_run", pullfrog, NONE), null);
  });
});

const seen = (runs: unknown[], at: number, naming = NONE) => {
  const { ci, review } = readChecks({ check_runs: runs }, naming);
  const made = run({ run: 1, job: "implement", end: "pr-created", endedAt: T0, madePr: 20 });
  const heads = [{ pr: 20, sha: "a1", firstSeenAt: T0 }];
  return plan(
    { issue: 7, runs: [made], waits: [], heads, closedAt: null },
    observed({ labels: WORKING, pull: pull({ ci, review }) }),
    at,
  );
};
const readied = (p: ReturnType<typeof seen>) => p.actions.some((a) => a.type === "ready");

describe("レビュー役を使うリポジトリで、CI_CHECK_NAMES がそろうのを待つ", () => {
  const SONAR = checkRun("SonarCloud Code Analysis", "sonarqubecloud");
  const early = [
    [SONAR, PULLFROG],
    [TITLE, PULLFROG],
    [CI, SONAR, PULLFROG],
  ];

  it("名前がそろうまでは、付いたものもレビューも通っていても、Ready にしない", () => {
    for (const runs of early) {
      assert.equal(readChecks({ check_runs: runs }).ci.state, "none");
      const p = seen(runs, T0 + MIN, DEFAULT_NAMING);
      assert.equal(p.phase, "review-wait");
      assert.ok(!readied(p));
    }
    assert.ok(readied(seen([CI, TITLE, SONAR, PULLFROG], T0 + MIN, DEFAULT_NAMING)));
  });

  it("名前を替えたリポジトリでは、その名前がそろうのを待つ（「 / 」を含む名前も）", () => {
    const { naming } = parseNaming({ CI_CHECK_NAMES: "scan / secrets,lint / workflows" });
    const scan = checkRun("scan / secrets", "github-actions");
    const lint = checkRun("lint / workflows", "github-actions");
    assert.ok(!readied(seen([scan, PULLFROG], T0 + MIN, naming)));
    assert.ok(readied(seen([scan, lint, PULLFROG], T0 + MIN, naming)));
  });

  it("付いたチェックが落ちていれば、そろうのを待たずに直す", () => {
    for (const [name, slug] of [
      ["pr-title", "github-actions"],
      ["SonarCloud Code Analysis", "sonarqubecloud"],
    ] as const) {
      const p = seen([checkRun(name, slug, "failure"), PULLFROG], T0 + MIN, DEFAULT_NAMING);
      assert.equal(p.phase, "fix-wait", name);
    }
  });

  it("衝突して CI が起動しない PR は、ほかのチェックが通っていても衝突を読む", () => {
    for (const runs of early) {
      const { ci, review } = readChecks({ check_runs: runs });
      assert.ok(needsConflictRead(pull({ ci, review })));
    }
  });

  it("付かないままなら、期限で人に知らせる", () => {
    for (const runs of early) {
      assert.equal(seen(runs, T0 + 5 * HOUR, DEFAULT_NAMING).wait, "expired");
    }
  });
});

describe("レビュー役を使わない", () => {
  it("CI が通れば Ready にする。既定の設定では、合否が無いので進まない", () => {
    const p = seen([CI, TITLE], T0 + MIN);
    assert.equal(p.phase, "approve-wait");
    assert.ok(p.actions.some((a) => a.type === "ready"));
    assert.equal(seen([CI, TITLE], T0 + MIN, DEFAULT_NAMING).phase, "review-wait");
  });

  it("CI が無い・途中・落ちた PR は通さない", () => {
    assert.equal(seen([], T0 + MIN).phase, "review-wait");
    assert.equal(seen([checkRun("check", "github-actions", null)], T0 + MIN).phase, "review-wait");
    assert.equal(
      seen([checkRun("check", "github-actions", "failure")], T0 + MIN).phase,
      "fix-wait",
    );
  });

  it("設定の名前の CI がそろうまでは、付いたものがすべて通っていても通さない", () => {
    const gate = checkRun("Socket Security: Pull Request Alerts", "socket-security");
    for (const runs of [[TITLE], [gate], [CI, gate]]) {
      const p = seen(runs, T0 + MIN);
      assert.equal(p.phase, "review-wait");
      assert.ok(!p.actions.some((a) => a.type === "ready"));
    }
    assert.equal(seen([CI, TITLE, gate], T0 + MIN).phase, "approve-wait");
  });

  it("分けた CI のジョブが付いて、まとめの check がまだ無ければ、ほかの門が先に通っても通さない", () => {
    const gate = checkRun("Socket Security: Pull Request Alerts", "socket-security");
    const others = [TITLE, gate, PULLFROG];
    for (const conclusion of [null, "success"]) {
      const early = [...others, checkRun("check-worker-1", "github-actions", conclusion)];
      assert.equal(readChecks({ check_runs: early }).ci.state, "pending");
      assert.equal(seen(early, T0 + MIN, DEFAULT_NAMING).phase, "review-wait");
    }
    const split = checkRun("check-worker-1", "github-actions", "success");
    assert.equal(seen([...others, split, CI], T0 + MIN, DEFAULT_NAMING).phase, "approve-wait");
    // 同じ形の名前でも、ほかの App のチェックは分けたジョブと読まない
    const other = [...others, checkRun("check-worker-1", "other-app")];
    assert.equal(readChecks({ check_runs: other }).ci.state, "none");
  });

  it("CI が期限まで動かなければ、レビューを起こし直さず人の番にする", () => {
    const p = seen([], T0 + 5 * HOUR);
    assert.equal(p.wait, "expired");
    assert.ok(!p.actions.some((a) => a.type === "fire"));
  });

  it("人の「変更を求める」レビューは、今までどおり数える", () => {
    const o = observe(
      {
        issue: { number: 7, state: "open", labels: [], assignees: [] },
        pulls: [
          {
            number: 20,
            state: "open",
            draft: true,
            head: { ref: "claude/issue-7", sha: "a1", repo: { full_name: "owner/repo" } },
            base: { ref: "main", repo: { full_name: "owner/repo" } },
          },
        ],
        checks: { check_runs: [CI] },
        reviews: [
          {
            user: { login: "dev-a" },
            state: "CHANGES_REQUESTED",
            submitted_at: "2026-12-16T00:00:00Z",
            commit_id: "a1",
            author_association: "MEMBER",
          },
        ],
      },
      NONE,
    );
    assert.equal(o?.pull?.review.state, "success");
    assert.notEqual(o?.pull?.changesRequestedAt, null);
  });
});
