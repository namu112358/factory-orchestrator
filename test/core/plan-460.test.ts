/**
 * Issue #460: マージの列（Trunk Merge Queue）で落ちて外れたが、頭の commit は合格の係の PR に、土台を取り込む（update-branch）。
 * 1 つの PR に 1 回まで。遅れていない・取り込めない・取り込んだ後にまた落ちたときは、今の直しの流れ。
 * 値はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { applyPlan, emptyLedger } from "../../src/director/core/plan-ledger.ts";
import {
  plan,
  type Ledger,
  type Plan,
  type PlanAction,
  type RunRow,
} from "../../src/director/core/plan.ts";
import {
  encodeRequested,
  parseRequested,
  type Requested,
} from "../../src/director/core/requeue.ts";
import {
  isUpdateBranchRequest,
  updateBranchCheck,
  updateBranchStale,
} from "../../src/dispatch/core/update-branch.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { REQUEUE_HOLD_MS } from "../../src/flow/core/rules.ts";
import {
  needsBehindRead,
  needsConflictRead,
  observe,
  readChecks,
  readsCheck,
  type Observed,
  type ObservedPull,
} from "../../src/github/core/observe.ts";
import { DEFAULT_NAMING } from "../../src/repository/core/naming.ts";

const T0 = Date.UTC(2026, 11, 18, 0, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const ISSUE = 7;
const NOW = T0 + 3 * HOUR;
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const WORKING = [LABELS.implement, LABELS.working];
const PASS = { state: "success", completedAt: T0 + HOUR } as const;

/** 列で落ちて外れた・頭は合格・土台より遅れている係の PR */
const pull = (o: Partial<ObservedPull> = {}): ObservedPull => ({
  number: 20,
  state: "open",
  draft: false,
  headSha: SHA_A,
  closedAt: null,
  ci: PASS,
  review: PASS,
  changesRequestedAt: null,
  conflict: false,
  conflictPending: false,
  queueFailed: true,
  behind: true,
  ...o,
});

const observed = (o: Partial<ObservedPull> = {}, labels = WORKING): Observed => ({
  issue: ISSUE,
  open: true,
  closedAt: null,
  labels,
  assignees: [],
  status: null,
  fields: {},
  pull: pull(o),
});

const run = (o: Partial<RunRow> & Pick<RunRow, "run" | "job">): RunRow => ({
  owner: null,
  pr: null,
  sha: null,
  requestedAt: T0,
  firedAt: T0,
  claimedAt: T0 + MIN,
  aliveAt: null,
  end: null,
  endedAt: null,
  madePr: null,
  ...o,
});

const ledger = (o: Partial<Ledger> = {}, ...more: RunRow[]): Ledger => ({
  ...emptyLedger(ISSUE),
  runs: [
    run({ run: 1, job: "implement", end: "pr-created", endedAt: T0 + 30 * MIN, madePr: 20 }),
    ...more,
  ],
  heads: [{ pr: 20, sha: SHA_A, firstSeenAt: T0 + 30 * MIN }],
  ...o,
});

const updates = (p: Plan) =>
  p.actions.filter(
    (a): a is Extract<PlanAction, { type: "update-branch" }> => a.type === "update-branch",
  );
const fires = (p: Plan) => p.actions.filter((a) => a.type === "fire");
const requested = (o: Partial<Requested> = {}): Requested => ({
  pr: 20,
  sha: SHA_A,
  at: NOW,
  ...o,
});

describe("列で落ちて外れた・頭は合格・土台より遅れている係の PR に、土台の取り込みを頼む", () => {
  it("取り込みを 1 つ頼み、レビュー待ちで頭が替わるのを待つ（取り込む前は直しの回を起動しない・Ready も頼まない）", () => {
    const p = plan(ledger(), observed(), NOW);
    assert.deepEqual(updates(p), [{ type: "update-branch", issue: ISSUE, pr: 20, sha: SHA_A }]);
    assert.equal(p.phase, "review-wait");
    assert.equal(p.job, null);
    assert.equal(p.nextAt, NOW + REQUEUE_HOLD_MS);
    assert.deepEqual(fires(p), []);
    assert.ok(!p.actions.some((a) => a.type === "ready"));
  });

  it("頼んだことは台帳に残り（applyPlan）、表の形で読み直せる", () => {
    const p = plan(ledger(), observed(), NOW);
    const next = applyPlan(ledger(), p.actions, NOW);
    assert.deepEqual(next.updateRequested, requested());
    assert.deepEqual(parseRequested(encodeRequested(next.updateRequested)), requested());
    assert.equal(parseRequested(null), null);
    assert.equal(parseRequested("x:y:z"), null);
  });
});

describe("同じ PR に 2 度は頼まない（1 つの PR に 1 回まで）", () => {
  it("同じ頭のまま: 待つ間はレビュー待ち。過ぎても替わらなければ、直しの回に任せる。2 度目は頼まない", () => {
    const done = ledger({ updateRequested: requested() });
    const holding = plan(done, observed(), NOW + MIN);
    assert.deepEqual(updates(holding), []);
    assert.equal(holding.phase, "review-wait");
    assert.equal(holding.nextAt, NOW + REQUEUE_HOLD_MS);
    const late = plan(done, observed(), NOW + REQUEUE_HOLD_MS);
    assert.deepEqual(updates(late), []);
    assert.equal(late.job, "fix");
    assert.equal(late.wait, null);
  });

  it("頭が替わった後にまた列で落ちた → 2 度目は頼まず、直しの回を起動する", () => {
    const done = ledger({ updateRequested: requested() });
    const p = plan(done, observed({ headSha: SHA_B }), NOW + HOUR);
    assert.deepEqual(updates(p), []);
    assert.equal(p.phase, "fix-wait");
    assert.deepEqual(
      fires(p).map((a) => a.type === "fire" && [a.job, a.pr, a.sha]),
      [["fix", 20, SHA_B]],
    );
  });

  it("ほかの PR に頼んだ印は数えない（新しい PR には 1 回頼む）", () => {
    const done = ledger({ updateRequested: requested({ pr: 19 }) });
    assert.equal(updates(plan(done, observed(), NOW)).length, 1);
  });
});

describe("取り込みを頼まないとき", () => {
  const cases: [string, Partial<ObservedPull>][] = [
    ["draft", { draft: true }],
    ["CI が落ちた", { ci: { state: "failure", completedAt: T0 } }],
    ["CI が流れている", { ci: { state: "pending", completedAt: null } }],
    ["Pullfrog の合否が通っていない", { review: { state: "pending", completedAt: null } }],
    ["変更を求めるレビュー", { changesRequestedAt: T0 }],
    ["土台と衝突", { conflict: true }],
    ["衝突を計算中", { conflictPending: true }],
    ["列で待っている・人が外した・列のチェックが無い", { queueFailed: false }],
    ["閉じた", { state: "closed", closedAt: T0 }],
  ];
  for (const [name, o] of cases) {
    it(name, () => {
      assert.deepEqual(updates(plan(ledger(), observed(o), NOW)), [], name);
    });
  }

  it("遅れていない: 取り込むものが無いので、直しの回に任せる", () => {
    const p = plan(ledger(), observed({ behind: false }), NOW);
    assert.deepEqual(updates(p), []);
    assert.equal(p.job, "fix");
    assert.equal(p.wait, null);
  });

  it("係の PR でない（係の回が無い）→ 人が進めている。何もしない", () => {
    const p = plan(emptyLedger(ISSUE), observed({}, [LABELS.implement]), NOW);
    assert.equal(p.phase, "human-driven");
    assert.deepEqual(updates(p), []);
  });

  it("係の回が動いている間は、その回に任せる", () => {
    const fix = run({ run: 2, job: "fix", pr: 20, sha: SHA_A, requestedAt: NOW - MIN });
    const p = plan(ledger({}, fix), observed(), NOW);
    assert.deepEqual(updates(p), []);
    assert.equal(p.phase, "fixing");
  });
});

/** CI と Pullfrog が通り、列のチェックが conclusion で終わっている（null は試している途中） */
const checkRuns = (conclusion: string | null) => ({
  check_runs: [
    { name: "check", status: "completed", conclusion: "success" },
    {
      name: "pullfrog-approval",
      status: "completed",
      conclusion: "success",
      app: { slug: "pullfrog" },
    },
    {
      name: DEFAULT_NAMING.queueCheck,
      status: conclusion === null ? "in_progress" : "completed",
      conclusion,
      app: { slug: "trunk-io" },
    },
  ],
});

describe("列で落ちて外れたこと・土台より遅れていることの読み", () => {
  it("列のチェックが失敗で終わっていれば、落ちた（queueFailed）。見直しの合図にする。ほかの終わり方・途中は読まない", () => {
    assert.equal(readChecks(checkRuns("failure")).queueFailed, true);
    const check = { name: DEFAULT_NAMING.queueCheck, appSlug: "trunk-io" };
    assert.equal(readsCheck({ ...check, conclusion: "failure" }), true);
    for (const conclusion of ["success", "cancelled", "neutral", "skipped", null]) {
      assert.equal(readChecks(checkRuns(conclusion)).queueFailed, false, String(conclusion));
      assert.equal(readsCheck({ ...check, conclusion }), false, String(conclusion));
    }
  });

  const issue = { number: ISSUE, state: "open", labels: [], assignees: [] };
  const pulls = [
    {
      number: 20,
      state: "open",
      draft: false,
      head: { ref: `claude/issue-${ISSUE}`, sha: SHA_A, repo: { full_name: "o/r" } },
      base: { repo: { full_name: "o/r" } },
    },
  ];
  const detail = { head: { sha: SHA_A }, mergeable: true, mergeable_state: "clean" };

  it("列で落ちて通った PR は、衝突と遅れを読む。遅れは compare の behind_by で読み、ほかの値・読まなければ false", () => {
    const reads = { issue, pulls, checks: checkRuns("failure"), reviews: [] };
    const first = observe(reads)?.pull ?? null;
    assert.equal(needsConflictRead(first), true);
    const second = observe({ ...reads, pull: detail })?.pull ?? null;
    assert.equal(needsBehindRead(second), true);
    assert.equal(second?.behind, false);
    const behind = (compare: unknown) => observe({ ...reads, pull: detail, compare })?.pull?.behind;
    assert.equal(behind({ status: "diverged", behind_by: 1, ahead_by: 2 }), true);
    assert.equal(behind({ status: "ahead", behind_by: 0, ahead_by: 2 }), false);
    assert.equal(behind({ behind_by: "1" }), false);
    assert.equal(behind(null), false);
  });

  it("遅れは、列で落ちて通った・衝突していない（計算中でない）・draft でない PR のときだけ読む", () => {
    assert.equal(needsBehindRead(pull()), true);
    for (const o of [
      { queueFailed: false },
      { draft: true },
      { conflict: true },
      { conflictPending: true },
      { ci: { state: "failure", completedAt: T0 } } as const,
      { changesRequestedAt: T0 },
      { state: "closed" } as const,
    ]) {
      assert.equal(needsBehindRead(pull(o)), false, JSON.stringify(o));
    }
  });
});

describe("受け手の確かめ（updateBranchCheck）", () => {
  const request = { kind: "update-branch", issue: ISSUE, pr: 20, sha: SHA_A } as const;
  const pr = (o: Record<string, unknown> = {}, head: Record<string, unknown> = {}) => ({
    number: 20,
    state: "open",
    draft: false,
    head: { ref: `claude/issue-${ISSUE}`, sha: SHA_A, repo: { full_name: "o/r" }, ...head },
    base: { repo: { full_name: "o/r" } },
    ...o,
  });

  it("開いていて、Issue のブランチで、頭が sha の PR だけ取り込む", () => {
    assert.ok(isUpdateBranchRequest(request));
    assert.ok(!isUpdateBranchRequest({ ...request, sha: "short" }));
    assert.equal(updateBranchCheck(request, pr()), "go");
  });

  it("閉じた・draft・ブランチが違う・頭が sha でない・fork・形が合わない → 呼ばない", () => {
    assert.equal(updateBranchCheck(request, pr({ state: "closed" })), "stale");
    assert.equal(updateBranchCheck(request, pr({ draft: true })), "stale");
    assert.equal(updateBranchCheck(request, pr({}, { ref: "claude/issue-8" })), "stale");
    assert.equal(updateBranchCheck(request, pr({}, { sha: SHA_B })), "stale");
    assert.equal(
      updateBranchCheck(request, pr({}, { repo: { full_name: "stranger/r" } })),
      "stale",
    );
    assert.equal(updateBranchCheck(request, null), "stale");
  });

  it("422（頭が替わった・もう追いついている・衝突）は古い頼み", () => {
    assert.equal(updateBranchStale(422), true);
    assert.equal(updateBranchStale(202), false);
    assert.equal(updateBranchStale(502), false);
  });
});
