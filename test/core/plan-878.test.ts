/**
 * Issue #878: CI とレビューが通った AI が作った PR に、門のチェック（GATE_CHECKS）のどれかが付かないまま GATE_MISSING_MS が過ぎたら、
 * 土台の取り込み（update-branch）を 1 回だけ頼む。遅れていない・取り込んでも付かないときは人待ち（gate-missing）。
 * 値はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { emptyLedger } from "../../src/director/core/plan-ledger.ts";
import {
  plan,
  type Ledger,
  type Plan,
  type PlanAction,
  type RunRow,
} from "../../src/director/core/plan.ts";
import { gateMissingDue, type Requested } from "../../src/director/core/requeue.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { GATE_CHECKS, GATE_MISSING_MS, REQUEUE_HOLD_MS } from "../../src/flow/core/rules.ts";
import {
  needsBehindRead,
  observe,
  readChecks,
  type Observed,
  type ObservedPull,
} from "../../src/github/core/observe.ts";

const T0 = Date.UTC(2026, 11, 22, 0, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const ISSUE = 7;
const PASSED_AT = T0 + HOUR;
const DUE = PASSED_AT + GATE_MISSING_MS;
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const WORKING = [LABELS.implement, LABELS.working];
const MISSING = GATE_CHECKS[0]!;

/** Ready・CI とレビューは合格・門のチェックが 1 つ付いていない・土台より遅れている AI が作った PR */
const pull = (o: Partial<ObservedPull> = {}): ObservedPull => ({
  number: 20,
  state: "open",
  draft: false,
  headSha: SHA_A,
  closedAt: null,
  ci: { state: "success", completedAt: PASSED_AT - 5 * MIN },
  review: { state: "success", completedAt: PASSED_AT },
  changesRequestedAt: null,
  conflict: false,
  reopenedAt: null,
  conflictPending: false,
  queueFailed: false,
  queueLeft: false,
  behind: true,
  gateMissing: [MISSING.name],
  ...o,
});

const observed = (
  o: Partial<ObservedPull> = {},
  labels: Observed["labels"] = WORKING,
): Observed => ({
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

const ledger = (o: Partial<Ledger> = {}): Ledger => ({
  ...emptyLedger(ISSUE),
  runs: [run({ run: 1, job: "implement", end: "pr-created", endedAt: T0 + 30 * MIN, madePr: 20 })],
  heads: [{ pr: 20, sha: SHA_A, firstSeenAt: T0 + 30 * MIN }],
  ...o,
});

const updates = (p: Plan) =>
  p.actions.filter(
    (a): a is Extract<PlanAction, { type: "update-branch" }> => a.type === "update-branch",
  );
const requested = (o: Partial<Requested> = {}): Requested => ({
  pr: 20,
  sha: SHA_A,
  at: DUE,
  ...o,
});

describe("門のチェックが付かないまま待つ間", () => {
  it("過ぎるまでは Approve 待ちのまま、過ぎる時刻に見直す（取り込みは頼まない）", () => {
    const p = plan(ledger(), observed(), DUE - MIN);
    assert.equal(p.phase, "approve-wait");
    assert.equal(p.wait, null);
    assert.ok(p.nextAt !== null && p.nextAt <= DUE);
    assert.deepEqual(updates(p), []);
  });

  it("待つ時刻は、CI とレビューの最後に終わった時刻から数える。欠けていなければ数えない", () => {
    assert.equal(gateMissingDue(pull()), DUE);
    assert.equal(
      gateMissingDue(pull({ ci: { state: "success", completedAt: PASSED_AT + MIN } })),
      DUE + MIN,
    );
    assert.equal(gateMissingDue(pull({ gateMissing: [] })), null);
    const { gateMissing: _, ...unread } = pull();
    assert.equal(gateMissingDue(unread), null);
  });

  it("門のチェックがそろっていれば、今までどおり Approve 待ちで、見直しの時刻も足さない", () => {
    const p = plan(ledger(), observed({ gateMissing: [] }), DUE + HOUR);
    assert.equal(p.phase, "approve-wait");
    assert.deepEqual(updates(p), []);
    assert.equal(plan(ledger(), observed({ gateMissing: [] }), DUE - MIN).nextAt, p.nextAt);
  });
});

describe("過ぎても付かない", () => {
  it("遅れていれば、取り込みを 1 つ頼み、レビュー待ちで頭が替わるのを待つ", () => {
    const p = plan(ledger(), observed(), DUE);
    assert.deepEqual(updates(p), [{ type: "update-branch", issue: ISSUE, pr: 20, sha: SHA_A }]);
    assert.equal(p.phase, "review-wait");
    assert.equal(p.nextAt, DUE + REQUEUE_HOLD_MS);
    assert.ok(!p.actions.some((a) => a.type === "fire"));
  });

  it("遅れていなければ、取り込んでも頭が替わらないので人待ち（gate-missing）", () => {
    const p = plan(ledger(), observed({ behind: false }), DUE);
    assert.deepEqual(updates(p), []);
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "gate-missing");
    assert.ok(p.actions.some((a) => a.type === "labels" && a.add.includes(LABELS.help)));
  });

  it("頼んだ後、同じ頭のまま: 待つ間はレビュー待ち、過ぎたら人待ち", () => {
    const done = ledger({ updateRequested: requested() });
    const holding = plan(done, observed(), DUE + MIN);
    assert.deepEqual(updates(holding), []);
    assert.equal(holding.phase, "review-wait");
    const late = plan(done, observed(), DUE + REQUEUE_HOLD_MS);
    assert.equal(late.wait, "gate-missing");
  });

  it("取り込んで頭が替わった後も、新しい頭で付かないまま過ぎたら、2 度目は頼まず人待ち", () => {
    const done = ledger({ updateRequested: requested() });
    const later = PASSED_AT + 2 * HOUR;
    const fresh = {
      headSha: SHA_B,
      ci: { state: "success", completedAt: later },
      review: { state: "success", completedAt: later },
    } as const;
    const waiting = plan(done, observed(fresh), later + MIN);
    assert.equal(waiting.phase, "approve-wait");
    const p = plan(done, observed(fresh), later + GATE_MISSING_MS);
    assert.deepEqual(updates(p), []);
    assert.equal(p.wait, "gate-missing");
  });
});

describe("人待ち（gate-missing）の解け方", () => {
  const WAITED = DUE + HOUR;
  const HELP = [...WORKING, LABELS.help];
  const waiting = (reason: "gate-missing" | "reopened" = "gate-missing", releasedAt?: number) =>
    ledger({
      waits: [
        {
          reason,
          since: DUE,
          labelWrittenAt: DUE,
          releasedAt: releasedAt ?? null,
          labelClearedAt: releasedAt ?? null,
          run: null,
          sha: SHA_A,
          toldAt: null,
        },
      ],
    });

  it("同じ頭に遅れて付いて全部通れば、自動で解いて Approve 待ちに戻す", () => {
    const p = plan(waiting(), observed({ gateMissing: [] }, HELP), WAITED);
    assert.equal(p.phase, "approve-wait");
    assert.ok(p.actions.some((a) => a.type === "unwait"));
    assert.ok(p.actions.some((a) => a.type === "labels" && a.remove.includes(LABELS.help)));
  });

  it("欠けたまま・付いたが流れている間は解かない。付いて落ちたら解いて直しへ", () => {
    assert.equal(plan(waiting(), observed({}, HELP), WAITED).wait, "gate-missing");
    const running = { gateMissing: [], ci: { state: "pending", completedAt: null } } as const;
    assert.equal(plan(waiting(), observed(running, HELP), WAITED).wait, "gate-missing");
    const red = { gateMissing: [], ci: { state: "failure", completedAt: WAITED } } as const;
    assert.equal(plan(waiting(), observed(red, HELP), WAITED).phase, "fix-wait");
  });

  it("頭が替わったら解く", () => {
    const p = plan(waiting(), observed({ headSha: SHA_B }, HELP), DUE - MIN);
    assert.equal(p.phase, "approve-wait");
  });

  it("人が解いた後は、同じ頭では出し直さない", () => {
    const p = plan(waiting("gate-missing", WAITED), observed({ behind: false }), WAITED + MIN);
    assert.equal(p.phase, "approve-wait");
  });

  it("開き直しの人待ち（reopened）は、門のチェックがそろっていても解かない", () => {
    const p = plan(waiting("reopened"), observed({ gateMissing: [] }, HELP), WAITED);
    assert.equal(p.wait, "reopened");
  });
});

describe("頼まないとき", () => {
  const cases: [string, Partial<ObservedPull>][] = [
    ["draft（Ready の前）", { draft: true }],
    ["CI が流れている", { ci: { state: "pending", completedAt: null } }],
    ["Pullfrog の合否が通っていない", { review: { state: "pending", completedAt: null } }],
    ["変更を求めるレビュー", { changesRequestedAt: T0 }],
    ["土台と衝突", { conflict: true }],
    ["閉じた", { state: "closed", closedAt: T0 }],
  ];
  for (const [name, o] of cases) {
    it(name, () => {
      const p = plan(ledger(), observed(o), DUE + HOUR);
      assert.deepEqual(updates(p), [], name);
      assert.notEqual(p.wait, "gate-missing", name);
    });
  }

  it("AI が作った PR でない（AI の回が無い）→ 何もしない", () => {
    const p = plan(emptyLedger(ISSUE), observed({}, [LABELS.implement]), DUE + HOUR);
    assert.equal(p.phase, "human-driven");
    assert.deepEqual(updates(p), []);
  });
});

describe("付いていない門のチェックの読み", () => {
  const passed = [
    { name: "check", status: "completed", conclusion: "success", app: { slug: "github-actions" } },
    {
      name: "pullfrog-approval",
      status: "completed",
      conclusion: "success",
      app: { slug: "pullfrog" },
    },
  ];
  const gate = (name: string, slug: string) => ({
    name,
    status: "completed",
    conclusion: "success",
    app: { slug },
  });
  const all = GATE_CHECKS.map((g) => gate(g.name, g.appSlug));

  const known = GATE_CHECKS.map((g) => g.name);
  const missingOf = (runs: object[], gates?: readonly string[]) =>
    readChecks({ check_runs: [...passed, ...runs] }, undefined, gates).gateMissing;
  const withoutOne = all.filter((r) => r.name !== MISSING.name);

  it("付くはずの門のうち、決めた App が付けたものが無い名前を返す（ci のまとめは付いたものだけ）", () => {
    assert.deepEqual(missingOf(all, known), []);
    assert.deepEqual(missingOf(withoutOne, known), [MISSING.name]);
    assert.equal(readChecks({ check_runs: [...passed, ...withoutOne] }).ci.state, "success");
    assert.deepEqual(missingOf([...withoutOne, gate(MISSING.name, "someone-else")], known), [
      MISSING.name,
    ]);
    assert.deepEqual(missingOf([], known), known, "全部付かないときも拾う");
  });

  it("このリポジトリで付いたことの無い門は、欠けたと読まない（App を一部だけ入れた・入れていない）", () => {
    const partial = withoutOne.map((r) => r.name);
    assert.deepEqual(missingOf(withoutOne, partial), []);
    assert.deepEqual(missingOf(withoutOne), []);
    assert.deepEqual(missingOf([]), []);
    assert.deepEqual(readChecks({ check_runs: [...passed, ...withoutOne] }).gateSeen, partial);
  });

  it("付いているが流れている途中・neutral は、欠けたとは読まない（ci のまとめで pending）", () => {
    const running = { ...gate(MISSING.name, MISSING.appSlug), status: "in_progress" };
    const read = readChecks({ check_runs: [...passed, ...withoutOne, running] }, undefined, known);
    assert.deepEqual(read.gateMissing, []);
    assert.equal(read.ci.state, "pending");
  });

  it("observe は gateMissing を持ち、チェックを読まなければ空。欠けて通った PR は遅れを読む", () => {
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
    assert.deepEqual(observe({ issue, pulls, knownGates: known })?.pull?.gateMissing, []);
    const checks = { check_runs: [...passed, ...withoutOne] };
    const detail = { head: { sha: SHA_A }, mergeable: true, mergeable_state: "clean" };
    const o =
      observe({ issue, pulls, checks, reviews: [], pull: detail, knownGates: known })?.pull ?? null;
    assert.deepEqual(o?.gateMissing, [MISSING.name]);
    assert.equal(needsBehindRead(o), true);
    assert.equal(needsBehindRead(pull({ gateMissing: [] })), false);
    assert.equal(needsBehindRead(pull({ draft: true })), false);
  });
});
