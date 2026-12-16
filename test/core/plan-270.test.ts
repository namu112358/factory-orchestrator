/**
 * Approve 待ちで止まった係の PR（Issue #270）。
 * - マージの列のチェック（既定は Mergify の `Mergify Merge Queue`）の題が「列のテストで落ちて外れた」を示していたら、直しの回を
 *   起動する。列のチェックは、今あるチェックの答え（頭の commit の check-runs）から読む（読む回数を増やさない）
 * - 待っているだけ・人が外した・条件が外れた・列のチェックが無いときは起動しない
 * - 同じ頭に 2 度頼まない・直しの上限は、今の直しの決まりのまま
 * - 列のチェックの名前と題は設定で変えられる
 * - 土台が進んだ出来事（土台へ向けた PR のマージ・土台への送り）を見分ける
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { LABELS } from "../../src/core/labels.ts";
import { baseAdvanced } from "../../src/core/github.ts";
import { DEFAULT_NAMING, parseNaming } from "../../src/core/naming.ts";
import {
  needsConflictRead,
  observe,
  readChecks,
  readsCheck,
  type Observed,
  type ObservedPull,
} from "../../src/core/observe.ts";
import { prFact } from "../../src/core/pulls.ts";
import { plan, type Ledger, type Plan, type PlanAction, type RunRow } from "../../src/core/plan.ts";
import { emptyLedger } from "../../src/core/plan-ledger.ts";
import { MAX_FIXES, MERGE_QUEUE_CHECK } from "../../src/core/rules.ts";

const T0 = Date.UTC(2026, 11, 16, 0, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const ISSUE = 7;
const FAILED = "Dequeued — checks failed";
const WORKING = [LABELS.ready, LABELS.auto, LABELS.inProgress];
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
  queueFailed: false,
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

/** 係の実装の回が PR 20 を作って終えた台帳（ほかの回を後ろに足せる） */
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

/** 頭の commit の check-runs の答え（CI と Pullfrog が通り、列のチェックが title の題。title が無ければ列のチェックは無い） */
const checkRuns = (title?: string | null, name = MERGE_QUEUE_CHECK, startedAt = T0) => ({
  total_count: 3,
  check_runs: [
    {
      name: "check",
      status: "completed",
      conclusion: "success",
      started_at: new Date(T0).toISOString(),
    },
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
      name: MERGE_QUEUE_CHECK,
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
    assert.equal(naming.queueCheck, "Queue");
    assert.deepEqual(naming.queueFailedTitles, [
      "Removed — tests failed",
      "Dequeued — checks failed",
    ]);
    assert.equal(
      readChecks(checkRuns("Removed — tests failed", "Queue"), naming).queueFailed,
      true,
    );
    assert.equal(readChecks(checkRuns(FAILED), naming).queueFailed, false);
    // 既定（空・無し）は Mergify の名前と題
    assert.equal(DEFAULT_NAMING.queueCheck, "Mergify Merge Queue");
    assert.deepEqual(DEFAULT_NAMING.queueFailedTitles, [FAILED]);
  });

  it("observe: チェックの答えを読んだときだけ入れる（読まなければ false）。落ちたと分かっていれば衝突は読まない", () => {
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
    assert.equal(needsConflictRead(read?.pull ?? null), false);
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

  it("直しの上限（今の直しの決まりと同じ）を超えたら、人待ち（直しの上限・needs:help）", () => {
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
    const p = plan(ledger(...fixes), observed({ pull: pull({ queueFailed: true }) }), NOW);
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "fix-limit");
    assert.deepEqual(fires(p), []);
    assert.ok(p.actions.some((a) => a.type === "labels" && a.add.includes(LABELS.help)));
  });

  it("人が進めている PR（係の回が無い）では起動しない", () => {
    const p = plan(
      emptyLedger(ISSUE),
      observed({ labels: [LABELS.ready], pull: pull({ queueFailed: true }) }),
      NOW,
    );
    assert.equal(p.phase, "human-driven");
    assert.deepEqual(fires(p), []);
  });
});

describe("列のチェックの出来事で見直すか（readsCheck）", () => {
  it("落ちたと読む題のときだけ見直す（待っている間に題が変わるたびには読まない）。題の無い古い事実は見直す", () => {
    const q = { name: MERGE_QUEUE_CHECK, appSlug: "mergify" };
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
    const queue = prFact("check_run", event(MERGE_QUEUE_CHECK));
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
    assert.ok(baseAdvanced("pull_request", merged("probe/setup")));
    assert.ok(baseAdvanced("push", { ref: "refs/heads/probe/setup", deleted: false }));
  });

  it("ほかのブランチへのマージ・マージせずに閉じた・開いた・ほかのブランチへの送り・ブランチを消した送り・ほかの出来事なら偽", () => {
    assert.ok(!baseAdvanced("pull_request", merged("main")));
    assert.ok(!baseAdvanced("pull_request", merged("probe/setup", false)));
    assert.ok(!baseAdvanced("pull_request", merged("probe/setup", false, "opened")));
    assert.ok(!baseAdvanced("push", { ref: "refs/heads/feature/x" }));
    assert.ok(!baseAdvanced("push", { ref: "refs/heads/probe/setup", deleted: true }));
    assert.ok(!baseAdvanced("push", { ref: "refs/tags/probe/setup" }));
    assert.ok(!baseAdvanced("check_run", { ref: "refs/heads/probe/setup" }));
    assert.ok(!baseAdvanced("push", null));
  });

  it("土台のブランチは設定（BASE_BRANCH）に従う", () => {
    const { naming } = parseNaming({ BASE_BRANCH: "main" });
    assert.ok(baseAdvanced("push", { ref: "refs/heads/main" }, naming));
    assert.ok(baseAdvanced("pull_request", merged("main"), naming));
    assert.ok(!baseAdvanced("push", { ref: "refs/heads/probe/setup" }, naming));
  });
});
