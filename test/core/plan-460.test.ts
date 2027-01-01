/**
 * Issue #460: マージの列（Mergify）から外れたが、頭の commit は合格の AI が作った PR を、土台の取り込み（update-branch）で列に戻す。
 * 1 つの PR に 1 回まで。取り込めない・取り込んでも戻らないときは人待ち（reopened）、列のテストで落ちたら今の直しの流れ。
 * 列のテストで落ちて、その頭に頼む直しも無ければ、すぐ人待ち（Issue #1521）。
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
  type WaitRow,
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
import { MERGIFY } from "../../src/repository/core/merge-queue.ts";

const T0 = Date.UTC(2026, 11, 18, 0, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const ISSUE = 7;
const NOW = T0 + 3 * HOUR;
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const FAILED = "Dequeued — checks failed";
const TIMEOUT = "Dequeued — checks timeout";
const WORKING = [LABELS.implement, LABELS.working];
const PASS = { state: "success", completedAt: T0 + HOUR } as const;

/** 列から外れた（時間切れ）・頭は合格・土台より遅れている AI が作った PR */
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
  reopenedAt: null,
  conflictPending: false,
  queueFailed: false,
  queueLeft: true,
  behind: true,
  ...o,
});

const observed = (o: Partial<ObservedPull> = {}, labels: string[] = WORKING): Observed => ({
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

/** 理由のラベルを書き終えた人待ち（今の姿にラベルが無ければ、人が解いた） */
const wait = (o: Pick<WaitRow, "reason" | "run" | "since">): WaitRow => ({
  labelWrittenAt: o.since,
  releasedAt: null,
  labelClearedAt: null,
  sha: SHA_A,
  toldAt: null,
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
  tries: 0,
  ...o,
});

describe("列から外れた・頭は合格・土台より遅れている AI が作った PR に、土台の取り込みを頼む", () => {
  it("取り込みを 1 つ頼み、レビュー待ちで頭が替わるのを待つ（Approve 待ちにしない・Ready も頼まない）", () => {
    const p = plan(ledger(), observed(), NOW);
    assert.deepEqual(updates(p), [{ type: "update-branch", issue: ISSUE, pr: 20, sha: SHA_A }]);
    assert.equal(p.phase, "review-wait");
    assert.equal(p.nextAt, NOW + REQUEUE_HOLD_MS);
    assert.deepEqual(fires(p), []);
    assert.ok(!p.actions.some((a) => a.type === "ready"));
  });

  it("列のテストで落ちた（queueFailed）でも、取り込む前は直しの回を起動しない", () => {
    const p = plan(ledger(), observed({ queueFailed: true }), NOW);
    assert.equal(updates(p).length, 1);
    assert.equal(p.job, null);
    assert.deepEqual(fires(p), []);
  });

  it("頼んだことは台帳に残り（applyPlan）、表の形で読み直せる", () => {
    const p = plan(ledger(), observed(), NOW);
    const next = applyPlan(ledger(), p.actions, NOW);
    assert.deepEqual(next.updateRequested, requested());
    assert.deepEqual(parseRequested(encodeRequested(next.updateRequested)), requested());
    assert.deepEqual(parseRequested(`20:${SHA_A}:${NOW}`), requested(), "前の版の形");
    const tried = requested({ tries: 3 });
    assert.deepEqual(parseRequested(encodeRequested(tried)), tried);
    assert.equal(parseRequested(null), null);
    assert.equal(parseRequested("x:y:z"), null);
  });
});

describe("同じ PR に 2 度は頼まない（1 つの PR に 1 回まで）", () => {
  it("同じ頭のまま: 待つ間はレビュー待ち。過ぎても替わらなければ人待ち（reopened）。2 度目は頼まない", () => {
    const done = ledger({ updateRequested: requested() });
    const holding = plan(done, observed(), NOW + MIN);
    assert.deepEqual(updates(holding), []);
    assert.equal(holding.phase, "review-wait");
    assert.equal(holding.nextAt, NOW + REQUEUE_HOLD_MS);
    const late = plan(done, observed(), NOW + REQUEUE_HOLD_MS);
    assert.deepEqual(updates(late), []);
    assert.equal(late.phase, "human-wait");
    assert.equal(late.wait, "reopened");
    assert.ok(late.actions.some((a) => a.type === "labels" && a.add.includes(LABELS.help)));
  });

  it("頭が替わった後にまた時間切れで外れた → 2 度目は頼まず人待ち（reopened）", () => {
    const done = ledger({ updateRequested: requested() });
    const p = plan(done, observed({ headSha: SHA_B }), NOW + HOUR);
    assert.deepEqual(updates(p), []);
    assert.equal(p.wait, "reopened");
    assert.deepEqual(fires(p), []);
  });

  it("頭が替わった後に列のテストで落ちた（queueFailed）→ 今までどおり直しの回を起動する", () => {
    const done = ledger({ updateRequested: requested() });
    const p = plan(done, observed({ headSha: SHA_B, queueFailed: true }), NOW + HOUR);
    assert.deepEqual(updates(p), []);
    assert.equal(p.phase, "fix-wait");
    assert.deepEqual(
      fires(p).map((a) => a.type === "fire" && [a.job, a.pr, a.sha]),
      [["fix", 20, SHA_B]],
    );
  });

  it("同じ頭のまま待つ間を過ぎ、列のテストで落ちていれば、直しの回に任せる", () => {
    const done = ledger({ updateRequested: requested() });
    const p = plan(done, observed({ queueFailed: true }), NOW + REQUEUE_HOLD_MS);
    assert.deepEqual(updates(p), []);
    assert.equal(p.job, "fix");
  });

  it("ほかの PR に頼んだ印は数えない（新しい PR には 1 回頼む）", () => {
    const done = ledger({ updateRequested: requested({ pr: 19 }) });
    assert.equal(updates(plan(done, observed(), NOW)).length, 1);
  });
});

describe("列のテストで落ちて外れ、その頭に頼む直しが無い → すぐ人待ち（reopened。Issue #1521）", () => {
  /** push せずに終わった直しの回 */
  const fixed = run({ run: 2, job: "fix", pr: 20, sha: SHA_A, end: "fixed", endedAt: T0 + HOUR });
  const failed: Partial<ObservedPull> = { queueFailed: true };
  /** 台帳に書いた後の姿（人待ちに入った） */
  const waiting = () => {
    const before = ledger({ updateRequested: requested({ at: 0 }) }, fixed);
    const p = plan(before, observed(failed), NOW);
    assert.equal(p.wait, "reopened");
    return applyPlan(before, p.actions, NOW);
  };
  const HELD: string[] = [...WORKING, LABELS.help];

  it("門のチェックの動かし直しで頼んだ 6 分後に外れても、最初の見直しで人待ち。知らせは 1 回", () => {
    const missing = observed({ queueLeft: false, gateMissing: ["gate"] });
    const asked = plan(ledger({}, fixed), missing, NOW);
    assert.equal(updates(asked)[0]?.retry?.tries, 1);
    const requestedAt = applyPlan(ledger({}, fixed), asked.actions, NOW);
    // 門がそろって列に入ったのを見た見直しがあっても、無くても同じ
    const inQueue = plan(requestedAt, observed({ queueLeft: false }), NOW + 4 * MIN);
    const settled = applyPlan(requestedAt, inQueue.actions, NOW + 4 * MIN);
    for (const before of [requestedAt, settled]) {
      const p = plan(before, observed(failed), NOW + 6 * MIN);
      assert.equal(p.phase, "human-wait");
      assert.equal(p.wait, "reopened");
      assert.equal(p.actions.filter((a) => a.type === "wait").length, 1);
      assert.deepEqual(updates(p), []);
      assert.deepEqual(fires(p), []);
    }
  });

  it("門のチェックの動かし直しの後でも、時間切れで外れたときは、頭が替わるのを待つ", () => {
    const before = ledger({ updateRequested: requested({ tries: 1 }) }, fixed);
    const p = plan(before, observed(), NOW + 6 * MIN);
    assert.equal(p.phase, "review-wait");
    assert.equal(p.nextAt, NOW + REQUEUE_HOLD_MS);
  });

  it("列から外れたために頼んだ取り込みは、今までどおり頭が替わるのを待ってから人待ち", () => {
    const before = ledger({ updateRequested: requested() }, fixed);
    assert.equal(plan(before, observed(failed), NOW + 6 * MIN).phase, "review-wait");
    assert.equal(plan(before, observed(failed), NOW + REQUEUE_HOLD_MS).wait, "reopened");
  });

  it("取り込むものが無い（土台に遅れていない）ときも人待ち", () => {
    const p = plan(ledger({}, fixed), observed({ ...failed, behind: false }), NOW);
    assert.deepEqual(updates(p), []);
    assert.equal(p.wait, "reopened");
  });

  it("まだ直しを頼んでいない頭なら、動かし直しの後でも直しの回が動く", () => {
    const before = ledger({ updateRequested: requested({ at: 0 }) });
    const p = plan(before, observed(failed), NOW + 6 * MIN);
    assert.deepEqual(
      fires(p).map((a) => a.type === "fire" && [a.job, a.pr, a.sha]),
      [["fix", 20, SHA_A]],
    );
  });

  it("同じ頭のまま見直しをくり返しても、CI が流れ直しても解けない", () => {
    let current = waiting();
    const pending = { ci: { state: "pending", completedAt: null } } as const;
    for (const [n, o] of [failed, { ...failed, ...pending }, failed, failed].entries()) {
      const now = NOW + (n + 1) * HOUR;
      const p = plan(current, observed(o, HELD), now);
      assert.equal(p.wait, "reopened");
      assert.ok(!p.actions.some((a) => a.type === "wait" || a.type === "unwait"));
      current = applyPlan(current, p.actions, now);
    }
  });

  it("頭が替わった・閉じた・ほかも落ちた・衝突した・チェックが止まったら解ける", () => {
    const at = { completedAt: NOW };
    const cases: Partial<ObservedPull>[] = [
      { headSha: SHA_B, queueLeft: false, queueFailed: false },
      { state: "closed", closedAt: NOW },
      { ...failed, ci: { state: "failure", ...at } },
      { ...failed, review: { state: "failure", ...at } },
      { ...failed, changesRequestedAt: NOW },
      { ...failed, conflict: true },
      { ...failed, ci: { state: "cancelled", ...at } },
    ];
    for (const o of cases) {
      const p = plan(waiting(), observed(o, HELD), NOW + HOUR);
      assert.ok(
        p.actions.some((a) => a.type === "unwait"),
        JSON.stringify(o),
      );
    }
    const back = plan(waiting(), observed(cases[0], HELD), NOW + HOUR);
    assert.equal(back.phase, "approve-wait");
  });

  it("時間切れで人待ちになった頭が、後で列のテストで落ち、直しをまだ頼んでいなければ、解いて直しの回に進む", () => {
    const before = ledger({ updateRequested: requested({ at: 0 }) });
    const timedOut = plan(before, observed(), NOW);
    assert.equal(timedOut.wait, "reopened");
    const held = applyPlan(before, timedOut.actions, NOW);
    assert.equal(plan(held, observed(failed, HELD), NOW + HOUR).job, "fix");
  });

  it("時間切れの人待ちの後に直しの回まで進み、push せずに終わったら、もう一度だけ人待ちにする", () => {
    const early = {
      reason: "reopened" as const,
      since: T0 + 40 * MIN,
      labelWrittenAt: T0 + 40 * MIN,
      releasedAt: T0 + 50 * MIN,
      labelClearedAt: T0 + 50 * MIN,
      run: null,
      sha: SHA_A,
      toldAt: T0 + 40 * MIN,
    };
    const later = { ...fixed, requestedAt: T0 + 50 * MIN };
    const before = ledger({ waits: [early], updateRequested: requested({ at: 0 }) }, later);
    const p = plan(before, observed(failed), NOW);
    assert.equal(p.wait, "reopened");
    const held = applyPlan(before, p.actions, NOW);
    const written = held.waits.map((w) => ({ ...w, labelWrittenAt: w.labelWrittenAt ?? NOW }));
    const released = plan({ ...held, waits: written }, observed(failed), NOW + MIN);
    assert.equal(released.phase, "review-wait", "人が解いた後は出し直さない");
    // 直しを頼んでいなければ、前の人待ちを数える
    const timedOut = ledger({ waits: [early], updateRequested: requested({ at: 0 }) });
    assert.notEqual(plan(timedOut, observed(), NOW).wait, "reopened");
  });

  it("レビュー待ちの期限が過ぎてから列で落ちても、expired でなく reopened で 1 回だけ人待ち。人が解いた後の期限切れは今までどおり", () => {
    const now = NOW + 24 * HOUR;
    const before = ledger({ updateRequested: requested({ at: 0 }) }, fixed);
    const p = plan(before, observed(failed), now);
    const waits = p.actions.filter((a) => a.type === "wait");
    assert.deepEqual(
      waits.map((a) => a.reason),
      ["reopened"],
    );
    assert.equal(p.wait, "reopened");
    const held = applyPlan(before, p.actions, now);
    const written = { ...held, waits: held.waits.map((w) => ({ ...w, labelWrittenAt: now })) };
    const released = plan(written, observed(failed), now + MIN);
    assert.equal(released.phase, "review-wait");
    const free = applyPlan(written, released.actions, now + MIN);
    assert.equal(plan(free, observed(failed), now + 5 * HOUR).wait, "expired");
  });

  it("直しの回の起動が続けて期限切れになった人待ち（expired）は、reopened に替えない", () => {
    const lost = (n: number) =>
      run({ run: n, job: "fix", pr: 20, sha: SHA_A, end: "expired", endedAt: T0 + n * MIN });
    const before = ledger({ updateRequested: requested({ at: 0 }) }, lost(2), lost(3), lost(4));
    assert.equal(plan(before, observed(failed), NOW).wait, "expired");
  });

  it("人が解いた後は、同じ頭では出し直さない", () => {
    let current = waiting();
    const written = current.waits.map((w) => ({ ...w, labelWrittenAt: NOW }));
    current = { ...current, waits: written };
    for (const now of [NOW + MIN, NOW + 2 * MIN, NOW + HOUR]) {
      const p = plan(current, observed(failed), now);
      assert.equal(p.phase, "review-wait");
      assert.ok(!p.actions.some((a) => a.type === "wait"));
      current = applyPlan(current, p.actions, now);
    }
  });
});

describe("列のテストで落ちた PR の、別の理由の人待ちを人が解く（Issue #1664）", () => {
  const failed: Partial<ObservedPull> = { queueFailed: true };

  it("始まらずに終わった直しの人待ちを人が解いたら、reopened にせず、列で落ちた頭の直しを頼み直す", () => {
    const lost = (n: number) =>
      run({ run: n, job: "fix", pr: 20, sha: SHA_A, end: "expired", endedAt: T0 + n * MIN });
    const held = wait({ reason: "expired", run: 3, since: T0 + 4 * MIN });
    const before = ledger(
      { waits: [held], updateRequested: requested({ at: 0 }) },
      lost(2),
      lost(3),
    );
    const p = plan(before, observed(failed), NOW + 24 * HOUR);
    assert.deepEqual([p.phase, p.wait, p.job], ["fix-wait", null, "fix"]);
  });

  it("頼む直しの無い PR で別の人待ちを解いたら、外の番の期限まで黙らず、次の見直しで reopened にする", () => {
    const now = NOW + 24 * HOUR;
    const fixed = run({ run: 2, job: "fix", pr: 20, sha: SHA_A, end: "fixed", endedAt: T0 + HOUR });
    const held = wait({ reason: "check-halted", run: null, since: T0 + 90 * MIN });
    const before = ledger({ waits: [held], updateRequested: requested({ at: 0 }) }, fixed);
    const p = plan(before, observed(failed), now);
    assert.deepEqual([p.phase, p.wait, p.nextAt], ["review-wait", null, now + MIN]);
    const free = applyPlan(before, p.actions, now);
    assert.equal(plan(free, observed(failed), now + MIN).wait, "reopened");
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
    ["列で待っている・列のチェックが無い", { queueLeft: false }],
    ["閉じた", { state: "closed", closedAt: T0 }],
  ];
  for (const [name, o] of cases) {
    it(name, () => {
      assert.deepEqual(updates(plan(ledger(), observed(o), NOW)), [], name);
    });
  }

  it("遅れていない: 取り込むものが無いので人待ち（reopened）。人が解いたら同じ頭では出し直さない", () => {
    const p = plan(ledger(), observed({ behind: false }), NOW);
    assert.deepEqual(updates(p), []);
    assert.equal(p.wait, "reopened");
    const released = ledger({
      waits: [
        {
          reason: "reopened",
          since: NOW,
          labelWrittenAt: NOW,
          releasedAt: NOW + MIN,
          labelClearedAt: NOW + MIN,
          run: null,
          sha: SHA_A,
          toldAt: null,
        },
      ],
    });
    assert.equal(plan(released, observed({ behind: false }), NOW + HOUR).phase, "approve-wait");
  });

  it("遅れていない・列のテストで落ちた → 今までどおり直しの回", () => {
    const p = plan(ledger(), observed({ behind: false, queueFailed: true }), NOW);
    assert.deepEqual(updates(p), []);
    assert.equal(p.job, "fix");
  });

  it("AI が作った PR でない（AI の回が無い）→ 人が進めている。何もしない", () => {
    const p = plan(emptyLedger(ISSUE), observed({}, [LABELS.implement]), NOW);
    assert.equal(p.phase, "human-driven");
    assert.deepEqual(updates(p), []);
  });

  it("AI の回が動いている間は、その回に任せる", () => {
    const at = NOW - MIN;
    const times = { requestedAt: at, firedAt: at, claimedAt: at };
    const fix = run({ run: 2, job: "fix", pr: 20, sha: SHA_A, ...times });
    const p = plan(ledger({}, fix), observed(), NOW);
    assert.deepEqual(updates(p), []);
    assert.equal(p.phase, "fixing");
  });
});

/** CI と Pullfrog が通り、列のチェックが title の題 */
const checkRuns = (title: string) => ({
  check_runs: [
    { name: "check", status: "completed", conclusion: "success" },
    { name: "pr-title", status: "completed", conclusion: "success" },
    {
      name: "pullfrog-approval",
      status: "completed",
      conclusion: "success",
      app: { slug: "pullfrog" },
    },
    {
      name: MERGIFY.check,
      status: "completed",
      conclusion: "neutral",
      app: { slug: "mergify" },
      output: { title },
    },
  ],
});

describe("列から外れたこと・土台より遅れていることの読み", () => {
  it("時間切れの題は、外れた（queueLeft）が落ちた（queueFailed）ではない。落ちた題はどちらも立つ。見直しの合図にする", () => {
    assert.deepEqual(
      [readChecks(checkRuns(TIMEOUT)).queueLeft, readChecks(checkRuns(TIMEOUT)).queueFailed],
      [true, false],
    );
    assert.deepEqual(
      [readChecks(checkRuns(FAILED)).queueLeft, readChecks(checkRuns(FAILED)).queueFailed],
      [true, true],
    );
    for (const title of [
      "Waiting for queue conditions to match",
      "Dequeued — pull request dequeued",
      "Dequeued — queue conditions no longer match",
    ]) {
      assert.equal(readChecks(checkRuns(title)).queueLeft, false, title);
    }
    const check = { name: MERGIFY.check, appSlug: "mergify" };
    assert.equal(readsCheck({ ...check, title: TIMEOUT }), true);
    assert.equal(readsCheck({ ...check, title: "Waiting for queue conditions to match" }), false);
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

  it("外れて通った PR は、衝突と遅れを読む。遅れは compare の behind_by で読み、ほかの値・読まなければ false", () => {
    const reads = { issue, pulls, checks: checkRuns(TIMEOUT), reviews: [] };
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

  it("遅れは、列から外れて通った・衝突していない（計算中でない）・draft でない PR のときだけ読む", () => {
    assert.equal(needsBehindRead(pull()), true);
    for (const o of [
      { queueLeft: false },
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

  it("門のチェックのための頼みは、draft でも通す。ほかの確かめは同じ", () => {
    const gates = { ...request, gates: true };
    assert.ok(isUpdateBranchRequest(gates));
    assert.equal(updateBranchCheck(gates, pr({ draft: true })), "go");
    assert.equal(updateBranchCheck({ ...request, gates: false }, pr({ draft: true })), "stale");
    assert.equal(updateBranchCheck(gates, pr({ draft: true }, { sha: SHA_B })), "stale");
    assert.equal(updateBranchCheck(gates, pr({ draft: true, state: "closed" })), "stale");
  });

  it("積む回の PR の印がある頼みも、draft でも通す。ほかの確かめは同じ", () => {
    const stacked = { ...request, stacked: true };
    assert.ok(isUpdateBranchRequest(stacked));
    assert.equal(updateBranchCheck(stacked, pr({ draft: true })), "go");
    assert.equal(updateBranchCheck({ ...request, stacked: false }, pr({ draft: true })), "stale");
    assert.equal(updateBranchCheck(stacked, pr({ draft: true }, { sha: SHA_B })), "stale");
    assert.equal(updateBranchCheck(stacked, pr({ draft: true, state: "closed" })), "stale");
  });

  it("422（頭が替わった・もう追いついている・衝突）は古い頼み", () => {
    assert.equal(updateBranchStale(422), true);
    assert.equal(updateBranchStale(202), false);
    assert.equal(updateBranchStale(502), false);
  });
});
