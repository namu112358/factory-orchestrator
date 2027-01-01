/**
 * Approve 待ちで止まった AI が作った PR。
 * - マージの列のチェック（既定は Mergify の `Mergify Merge Queue`）の題が「列のテストで落ちて外れた」を示していたら、直しの回を
 *   起動する。列のチェックは、今あるチェックの答え（頭の commit の check-runs）から読む（読む回数を増やさない）
 * - 待っているだけ・人が外した・条件が外れた・列のチェックが無いときは起動しない
 * - 同じ頭に 2 度頼まない・直しの上限は、今の直しの決まりのまま
 * - 列のチェックの名前と題は設定で変えられる
 * - 土台が進んだ出来事（土台へ向けた PR のマージ・土台への送り）を見分ける
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  conflictRecheck,
  DEFAULT_CONFLICT_RECHECK_MS,
  MAX_CONFLICT_RECHECKS,
  planSettings,
  emptyLedger,
} from "../../src/director/core/plan-ledger.ts";
import {
  plan,
  type Ledger,
  type Plan,
  type PlanAction,
  type RunRow,
} from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { MAX_FIXES } from "../../src/flow/core/rules.ts";
import { carryConflict, nextConflictSha } from "../../src/github/core/carry-conflict.ts";
import { baseAdvanced } from "../../src/github/core/github.ts";
import {
  needsConflictRead,
  observe,
  readChecks,
  readMergeable,
  readsCheck,
  type Observed,
  type ObservedPull,
} from "../../src/github/core/observe.ts";
import { prFact } from "../../src/github/core/pulls.ts";
import { MERGIFY } from "../../src/repository/core/merge-queue.ts";
import { DEFAULT_NAMING, parseNaming } from "../../src/repository/core/naming.ts";

const T0 = Date.UTC(2026, 11, 16, 0, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const ISSUE = 7;
const FAILED = "Dequeued — checks failed";
const WORKING = [LABELS.implement, LABELS.working];
const PASS = { state: "success", completedAt: T0 + HOUR } as const;

const pull = (o: Partial<ObservedPull> = {}): ObservedPull => ({
  number: 20,
  state: "open",
  draft: false,
  headSha: "a1",
  closedAt: null,
  ci: PASS,
  review: PASS,
  changesRequestedAt: null,
  conflict: false,
  reopenedAt: null,
  conflictPending: false,
  queueFailed: false,
  queueLeft: false,
  behind: false,
  ...o,
});

const observed = (o: Partial<Observed> = {}): Observed => ({
  issue: ISSUE,
  open: true,
  closedAt: null,
  labels: WORKING,
  assignees: [],
  status: null,
  fields: {},
  pull: pull(),
  ...o,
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

/** ほかの回を後ろに足せる */
const ledger = (...more: RunRow[]): Ledger => ({
  ...emptyLedger(ISSUE),
  runs: [
    run({ run: 1, job: "implement", end: "pr-created", endedAt: T0 + 30 * MIN, madePr: 20 }),
    ...more,
  ],
  heads: [{ pr: 20, sha: "a1", firstSeenAt: T0 + 30 * MIN }],
});

const fires = (p: Plan) =>
  p.actions.filter((a): a is Extract<PlanAction, { type: "fire" }> => a.type === "fire");

const NOW = T0 + 3 * HOUR;

/** CI と Pullfrog が通り、列のチェックが title の題。title が無ければ列のチェックは無い */
const checkRuns = (title?: string | null, name = MERGIFY.check, startedAt = T0) => ({
  total_count: 4,
  check_runs: [
    ...["check", "pr-title"].map((ci) => ({
      name: ci,
      status: "completed",
      conclusion: "success",
      started_at: new Date(T0).toISOString(),
    })),
    {
      name: "pullfrog-approval",
      status: "completed",
      conclusion: "success",
      app: { slug: "pullfrog" },
      started_at: new Date(T0).toISOString(),
    },
    ...(title === undefined
      ? []
      : [
          {
            name,
            status: "completed",
            conclusion: "neutral",
            app: { slug: "mergify" },
            started_at: new Date(startedAt).toISOString(),
            output: { title, summary: "（本文は読まない）" },
          },
        ]),
  ],
});

describe("列のチェックの読み（readChecks。今あるチェックの答えから読む）", () => {
  it("題が「Dequeued — checks failed」なら queueFailed。CI と Pullfrog の読みは変わらない", () => {
    const r = readChecks(checkRuns(FAILED));
    assert.equal(r.queueFailed, true);
    assert.equal(r.ci.state, "success");
    assert.equal(r.review.state, "success");
  });

  it("待っているだけ・人が外した・条件が外れた・題が無い・列のチェックが無いときは、落ちたと読まない", () => {
    for (const title of [
      "Waiting for queue conditions to match",
      "Dequeued — pull request dequeued",
      "Dequeued — queue conditions no longer match",
      null,
      undefined,
    ]) {
      assert.equal(readChecks(checkRuns(title)).queueFailed, false, String(title));
    }
  });

  it("同じ名前の列のチェックが何度も付いたら、いちばん新しく始まったものだけを読む", () => {
    const json = checkRuns(FAILED);
    json.check_runs.push({
      name: MERGIFY.check,
      status: "completed",
      conclusion: "neutral",
      app: { slug: "mergify" },
      started_at: new Date(T0 + MIN).toISOString(),
      output: { title: "Waiting for queue conditions to match", summary: "" },
    });
    assert.equal(readChecks(json).queueFailed, false);
  });

  it("名前と題は設定で変えられる（MERGE_QUEUE_CHECK・MERGE_QUEUE_FAILED_TITLES）。既定の名前のチェックは、設定を替えると読まない", () => {
    const { naming, problems } = parseNaming({
      MERGE_QUEUE_CHECK: " Queue ",
      MERGE_QUEUE_FAILED_TITLES: "Removed — tests failed, Dequeued — checks failed",
    });
    assert.deepEqual(problems, []);
    assert.equal(naming.mergeQueue?.check, "Queue");
    assert.deepEqual(naming.mergeQueue?.failedTitles, [
      "Removed — tests failed",
      "Dequeued — checks failed",
    ]);
    assert.equal(
      readChecks(checkRuns("Removed — tests failed", "Queue"), naming).queueFailed,
      true,
    );
    assert.equal(readChecks(checkRuns(FAILED), naming).queueFailed, false);
    // 既定（空・無し）は Mergify の名前と題
    assert.equal(DEFAULT_NAMING.mergeQueue?.check, "Mergify Merge Queue");
    assert.deepEqual(DEFAULT_NAMING.mergeQueue?.failedTitles, [FAILED]);
  });

  it("none なら列を使わない。列のチェックが付いていても読まず、出来事でも見直さない", () => {
    const { naming, problems } = parseNaming({
      MERGE_QUEUE_CHECK: "none",
      MERGE_QUEUE_FAILED_TITLES: FAILED,
    });
    assert.deepEqual(problems, []);
    assert.equal(naming.mergeQueue, null);
    for (const title of [FAILED, "Dequeued — checks timeout"]) {
      const read = readChecks(checkRuns(title), naming);
      assert.equal(read.queueFailed, false);
      assert.equal(read.queueLeft, false);
      assert.ok(!readsCheck({ name: MERGIFY.check, appSlug: "mergify", title }, naming));
    }
  });

  it("observe: チェックの答えを読んだときだけ入れる（読まなければ false）。列で落ちても、チェックが通っていれば衝突を読む（Issue #460）", () => {
    const issue = { number: ISSUE, state: "open", labels: [], assignees: [] };
    const pulls = [
      {
        number: 20,
        state: "open",
        draft: false,
        head: { ref: `claude/issue-${ISSUE}`, sha: "a1", repo: { full_name: "o/r" } },
        base: { repo: { full_name: "o/r" } },
      },
    ];
    const read = observe({ issue, pulls, checks: checkRuns(FAILED), reviews: [] });
    assert.equal(read?.pull?.queueFailed, true);
    assert.equal(read?.pull?.queueLeft, true);
    assert.equal(needsConflictRead(read?.pull ?? null), true);
    assert.equal(observe({ issue, pulls })?.pull?.queueFailed, false);
  });
});

describe("Approve 待ちの PR が、マージの列のテストで落ちて外れた", () => {
  it("直しの回を起動する（Approve 待ちにせず、Ready も頼まない）", () => {
    const p = plan(ledger(), observed({ pull: pull({ queueFailed: true, draft: true }) }), NOW);
    assert.equal(p.phase, "fix-wait");
    assert.equal(p.job, "fix");
    assert.deepEqual(
      fires(p).map((f) => [f.job, f.pr, f.sha]),
      [["fix", 20, "a1"]],
    );
    assert.ok(!p.actions.some((a) => a.type === "ready"));
  });

  it("列で待っているだけ・列のチェックが無い（queueFailed が false）なら、今までどおり Approve 待ち。起動しない", () => {
    const p = plan(ledger(), observed(), NOW);
    assert.equal(p.phase, "approve-wait");
    assert.deepEqual(fires(p), []);
  });

  it("直しを頼んだ同じ頭の commit には、2 度頼まない。直しが土台を取り込んで送り、通ると Approve 待ちに戻る", () => {
    const fix = run({ run: 2, job: "fix", pr: 20, sha: "a1", requestedAt: NOW, firedAt: NOW });
    const done = ledger({ ...fix, claimedAt: NOW + MIN, end: "fixed", endedAt: NOW + 30 * MIN });
    const same = plan(done, observed({ pull: pull({ queueFailed: true }) }), NOW + 31 * MIN);
    assert.deepEqual(fires(same), []);
    assert.notEqual(same.phase, "approve-wait");
    // 新しい頭（列のチェックはまだ付いていない）で通った → Approve 待ち
    const passed = plan(done, observed({ pull: pull({ headSha: "b2" }) }), NOW + 40 * MIN);
    assert.equal(passed.phase, "approve-wait");
    assert.deepEqual(fires(passed), []);
  });

  it("直しの上限（今の直しの決まりと同じ）を超え、見直しも済んでいたら、人待ち（直しの上限・state:needs-help）", () => {
    const fixes = Array.from({ length: MAX_FIXES }, (_, k) =>
      run({
        run: k + 2,
        job: "fix",
        pr: 20,
        sha: `f${k}`,
        requestedAt: T0 + HOUR + k * MIN,
        firedAt: T0 + HOUR + k * MIN,
        claimedAt: T0 + HOUR + k * MIN,
        end: "fixed",
        endedAt: T0 + HOUR + k * MIN + 1,
      }),
    );
    const reassessed = run({
      run: MAX_FIXES + 2,
      job: "reassess",
      pr: 20,
      sha: "f9",
      requestedAt: T0 + 2 * HOUR,
      firedAt: T0 + 2 * HOUR,
      claimedAt: T0 + 2 * HOUR,
      end: "fixed",
      endedAt: T0 + 2 * HOUR + 1,
    });
    const p = plan(
      ledger(...fixes, reassessed),
      observed({ pull: pull({ queueFailed: true }) }),
      NOW,
    );
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "fix-limit");
    assert.deepEqual(fires(p), []);
    assert.ok(p.actions.some((a) => a.type === "labels" && a.add.includes(LABELS.help)));
  });

  it("人が進めている PR（AI の回が無い）では起動しない", () => {
    const p = plan(
      emptyLedger(ISSUE),
      observed({ labels: [LABELS.implement], pull: pull({ queueFailed: true }) }),
      NOW,
    );
    assert.equal(p.phase, "human-driven");
    assert.deepEqual(fires(p), []);
  });
});

describe("列のチェックの出来事で見直すか（readsCheck）", () => {
  it("落ちたと読む題のときだけ見直す（待っている間に題が変わるたびには読まない）。題の無い古い事実は見直す", () => {
    const q = { name: MERGIFY.check, appSlug: "mergify" };
    assert.ok(readsCheck({ ...q, title: FAILED }));
    assert.ok(!readsCheck({ ...q, title: "Waiting for queue conditions to match" }));
    assert.ok(!readsCheck({ ...q, title: "Dequeued — pull request dequeued" }));
    assert.ok(!readsCheck({ ...q, title: null }));
    assert.ok(readsCheck(q));
  });

  it("チェックの事実は、列のチェックの題だけを残す（ほかのチェックの題は残さない）", () => {
    const event = (name: string) => ({
      action: "completed",
      check_run: {
        id: 1,
        name,
        head_sha: "a1",
        conclusion: "neutral",
        output: { title: FAILED },
        pull_requests: [],
      },
    });
    const queue = prFact("check_run", event(MERGIFY.check));
    assert.equal(queue?.kind === "check" ? queue.title : null, FAILED);
    const other = prFact("check_run", event("Summary"));
    assert.ok(other?.kind === "check" && !("title" in other));
  });
});

describe("土台が進んだ出来事（baseAdvanced）", () => {
  const merged = (base: string, mergedFlag = true, action = "closed") => ({
    action,
    pull_request: {
      number: 5,
      merged: mergedFlag,
      base: { ref: base },
      head: { ref: "x", repo: {} },
    },
  });

  it("土台へ向けた PR のマージ・土台への送りなら真", () => {
    assert.ok(baseAdvanced("pull_request", merged("main")));
    assert.ok(baseAdvanced("push", { ref: "refs/heads/main", deleted: false }));
  });

  it("ほかのブランチへのマージ・マージせずに閉じた・開いた・ほかのブランチへの送り・ブランチを消した送り・ほかの出来事なら偽", () => {
    assert.ok(!baseAdvanced("pull_request", merged("probe/setup")));
    assert.ok(!baseAdvanced("pull_request", merged("main", false)));
    assert.ok(!baseAdvanced("pull_request", merged("main", false, "opened")));
    assert.ok(!baseAdvanced("push", { ref: "refs/heads/feature/x" }));
    assert.ok(!baseAdvanced("push", { ref: "refs/heads/main", deleted: true }));
    assert.ok(!baseAdvanced("push", { ref: "refs/tags/main" }));
    assert.ok(!baseAdvanced("check_run", { ref: "refs/heads/main" }));
    assert.ok(!baseAdvanced("push", null));
  });

  it("土台のブランチは設定（BASE_BRANCH）に従う", () => {
    const { naming } = parseNaming({ BASE_BRANCH: "probe/setup" });
    assert.ok(baseAdvanced("push", { ref: "refs/heads/probe/setup" }, naming));
    assert.ok(baseAdvanced("pull_request", merged("probe/setup"), naming));
    assert.ok(!baseAdvanced("push", { ref: "refs/heads/main" }, naming));
  });
});

describe("衝突が計算中（mergeable が null・unknown）のとき（Issue #270）", () => {
  const pr = (mergeable: boolean | null, state: string, sha = "a1") => ({
    head: { sha },
    mergeable,
    mergeable_state: state,
  });

  it("readMergeable: 衝突・衝突していない・計算中を分ける。頭が違う・形が合わないときは衝突していない", () => {
    assert.equal(readMergeable(pr(false, "dirty"), "a1"), "conflict");
    assert.equal(readMergeable(pr(true, "clean"), "a1"), "clean");
    assert.equal(readMergeable(pr(null, "unknown"), "a1"), "unknown");
    assert.equal(readMergeable(pr(true, "unknown"), "a1"), "unknown");
    assert.equal(readMergeable(pr(null, "blocked"), "a1"), "unknown");
    assert.equal(readMergeable(pr(null, "unknown", "b2"), "a1"), "clean");
    assert.equal(readMergeable(null, "a1"), "clean");
  });

  it("observe: 計算中なら conflictPending（衝突はしていないものとして読む）", () => {
    const issue = { number: ISSUE, state: "open", labels: [], assignees: [] };
    const pulls = [
      {
        number: 20,
        state: "open",
        draft: false,
        head: { ref: `claude/issue-${ISSUE}`, sha: "a1", repo: { full_name: "o/r" } },
        base: { repo: { full_name: "o/r" } },
      },
    ];
    const read = observe({
      issue,
      pulls,
      checks: checkRuns(),
      reviews: [],
      pull: pr(null, "unknown"),
    });
    assert.equal(read?.pull?.conflict, false);
    assert.equal(read?.pull?.conflictPending, true);
    const dirty = observe({
      issue,
      pulls,
      checks: checkRuns(),
      reviews: [],
      pull: pr(false, "dirty"),
    });
    assert.deepEqual([dirty?.pull?.conflict, dirty?.pull?.conflictPending], [true, false]);
  });

  it("carryConflict: 前の見直しが同じ頭に衝突を読んでいれば、計算中でも衝突のまま（直しの待ちから戻さない）", () => {
    const pending = observed({ pull: pull({ conflictPending: true }) });
    const carried = carryConflict(pending, "a1");
    assert.equal(carried.pull?.conflict, true);
    assert.equal(plan(ledger(), carried, NOW).phase, "fix-wait");
    // 前の衝突が無い・頭が違う・計算中でない → そのまま（Approve 待ち）
    assert.equal(carryConflict(pending, null).pull?.conflict, false);
    assert.equal(carryConflict(pending, "z9").pull?.conflict, false);
    assert.equal(carryConflict(observed(), "a1").pull?.conflict, false);
    assert.equal(plan(ledger(), carryConflict(pending, null), NOW).phase, "approve-wait");
  });

  it("nextConflictSha: 開いた PR が無ければ消し、計算中なら前の控えのまま、衝突していれば今の頭、していなければ消す", () => {
    assert.equal(nextConflictSha(null, "z9"), null);
    const closed = pull({ state: "closed", conflict: true, conflictPending: true });
    assert.equal(nextConflictSha(closed, "z9"), null);
    const pending = pull({ conflict: true, conflictPending: true });
    assert.equal(nextConflictSha(pending, "z9"), "z9");
    assert.equal(nextConflictSha(pending, null), null);
    assert.equal(nextConflictSha(pull({ conflict: true }), "z9"), "a1");
    assert.equal(nextConflictSha(pull(), "z9"), null);
  });

  it("conflictRecheck: 計算中なら少し後に読み直す。上限で止め、計算中でなくなれば数えを戻す", () => {
    assert.deepEqual(conflictRecheck(false, 3, NOW, MIN), { count: 0, at: null });
    assert.deepEqual(conflictRecheck(true, 0, NOW, MIN), { count: 1, at: NOW + MIN });
    assert.deepEqual(conflictRecheck(true, MAX_CONFLICT_RECHECKS - 1, NOW, MIN), {
      count: MAX_CONFLICT_RECHECKS,
      at: NOW + MIN,
    });
    assert.deepEqual(conflictRecheck(true, MAX_CONFLICT_RECHECKS, NOW, MIN), {
      count: MAX_CONFLICT_RECHECKS,
      at: null,
    });
  });

  it("読み直すまでの間は設定（PLAN_CONFLICT_RECHECK_MS）で変えられる。読めない値は既定", () => {
    assert.equal(planSettings({}).conflictRecheckMs, DEFAULT_CONFLICT_RECHECK_MS);
    assert.equal(planSettings({ PLAN_CONFLICT_RECHECK_MS: "30000" }).conflictRecheckMs, 30_000);
    assert.equal(
      planSettings({ PLAN_CONFLICT_RECHECK_MS: "x" }).conflictRecheckMs,
      DEFAULT_CONFLICT_RECHECK_MS,
    );
  });
});
