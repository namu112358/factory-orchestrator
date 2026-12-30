/**
 * Issue #878: CI とレビューが通った AI が作った PR に、門のチェック（GATE_CHECKS）のどれかが付かないまま GATE_MISSING_MS が過ぎたら、
 * 付くまで、間隔を延ばしながら頭を替え続ける。何度か続けて付かなければ、人にも 1 回知らせる（gate-missing）。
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
import { gateMissingDue, gateRetryMs, type Requested } from "../../src/director/core/requeue.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import {
  GATE_CHECKS,
  GATE_MISSING_MS,
  GATE_RETRY_TELL,
  REQUEUE_HOLD_MS,
} from "../../src/flow/core/rules.ts";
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
  tries: 1,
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

/** 頭を替えたあとの、CI とレビューが at に通った姿（門は付いていない） */
const freshAt = (at: number, headSha = SHA_B): Partial<ObservedPull> => ({
  headSha,
  ci: { state: "success", completedAt: at },
  review: { state: "success", completedAt: at },
});

describe("過ぎても付かない", () => {
  it("遅れていれば取り込みを頼み、レビュー待ちで頭が替わるのを待つ", () => {
    const p = plan(ledger(), observed(), DUE);
    const retry = { tries: 1, nextAt: DUE + 2 * GATE_MISSING_MS, empty: false };
    assert.deepEqual(updates(p), [
      { type: "update-branch", issue: ISSUE, pr: 20, sha: SHA_A, retry },
    ]);
    assert.equal(p.phase, "review-wait");
    assert.equal(p.nextAt, DUE + REQUEUE_HOLD_MS);
    assert.ok(!p.actions.some((a) => a.type === "fire"));
    assert.deepEqual(applyPlan(ledger(), p.actions, DUE).updateRequested, requested());
  });

  it("遅れていなければ、空の commit で頭を替えるよう頼む", () => {
    const p = plan(ledger(), observed({ behind: false }), DUE);
    assert.equal(updates(p)[0]?.retry?.empty, true);
    assert.equal(p.wait, null);
  });

  it("間隔は、付かないたびに倍に延び、上限で止まる", () => {
    const hours = Array.from({ length: 9 }, (_, i) => gateRetryMs(i) / HOUR);
    assert.deepEqual(hours, [0.25, 0.5, 1, 2, 4, 8, 16, 24, 24]);
  });

  it("同じ頭のまま（取り込みを断られた）なら、次の時刻まで待って、空の commit で頼み直す", () => {
    const done = ledger({ updateRequested: requested() });
    const holding = plan(done, observed(), DUE + MIN);
    assert.deepEqual(updates(holding), []);
    assert.equal(holding.phase, "review-wait");
    const next = DUE + gateRetryMs(1);
    const waiting = plan(done, observed(), DUE + REQUEUE_HOLD_MS);
    assert.equal(waiting.phase, "approve-wait", "枠を占めない");
    assert.equal(waiting.nextAt, next);
    const again = updates(plan(done, observed(), next))[0]?.retry;
    assert.deepEqual([again?.tries, again?.empty], [2, true]);
  });

  it("新しい頭では、CI が通ってから GATE_MISSING_MS も待つ", () => {
    const done = ledger({ updateRequested: requested() });
    const passedAt = DUE + gateRetryMs(1);
    assert.deepEqual(updates(plan(done, observed(freshAt(passedAt)), passedAt)), []);
    const p = plan(done, observed(freshAt(passedAt)), passedAt + GATE_MISSING_MS);
    assert.equal(updates(p)[0]?.sha, SHA_B);
  });

  it("打ち切らずに続ける。人待ちは GATE_RETRY_TELL 回の後に 1 回だけ立て、人待ちの間も続ける", () => {
    let now = DUE;
    let current = ledger();
    let labels: Observed["labels"] = WORKING;
    const told: number[] = [];
    for (let n = 1; n <= 12; n++) {
      const seen = observed(
        n === 1 ? {} : freshAt(now - GATE_MISSING_MS, `${n}`.repeat(40)),
        labels,
      );
      const p = plan(current, seen, now);
      assert.equal(updates(p)[0]?.retry?.tries, n);
      if (p.actions.some((a) => a.type === "wait")) told.push(n);
      current = applyPlan(current, p.actions, now);
      if (p.phase === "human-wait") labels = [...WORKING, LABELS.help];
      now += gateRetryMs(n);
    }
    assert.deepEqual(told, [GATE_RETRY_TELL + 1]);
  });

  it("門がそろったら数え直す（次に欠けたときは、最初の間隔から）", () => {
    const done = ledger({ updateRequested: requested({ tries: 5 }) });
    const p = plan(done, observed({ gateMissing: [] }), DUE + MIN);
    assert.equal(p.phase, "approve-wait");
    const settled = applyPlan(done, p.actions, DUE + MIN);
    assert.equal(settled.updateRequested?.tries, 0);
    const again = plan(settled, observed(freshAt(DUE)), DUE + GATE_MISSING_MS);
    assert.equal(updates(again)[0]?.retry?.tries, 1);
  });

  it("知らせる回が、ほかの人待ちを解いた見直しと重なっても、次の見直しで知らせる", () => {
    const at = DUE + gateRetryMs(GATE_RETRY_TELL);
    const held = ledger({
      updateRequested: requested({ tries: GATE_RETRY_TELL }),
      waits: [
        {
          reason: "human",
          since: DUE,
          labelWrittenAt: DUE,
          releasedAt: null,
          labelClearedAt: null,
          run: null,
          sha: SHA_A,
          toldAt: null,
        },
      ],
    });
    const freed = plan(held, observed(), at);
    assert.ok(freed.actions.some((a) => a.type === "unwait"));
    assert.deepEqual(updates(freed), []);
    const next = freed.nextAt ?? 0;
    assert.ok(next > at);
    const p = plan(applyPlan(held, freed.actions, at), observed(), next);
    assert.equal(p.wait, "gate-missing");
    assert.equal(updates(p)[0]?.retry?.tries, GATE_RETRY_TELL + 1);
  });

  it("ほかの PR の回数は引き継がない", () => {
    const done = ledger({ updateRequested: requested({ pr: 19, tries: 5 }) });
    assert.equal(updates(plan(done, observed(), DUE))[0]?.retry?.tries, 1);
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

  it("頭が替わっただけでは解かない（動かし直すたびに知らせを繰り返さない）", () => {
    const p = plan(waiting(), observed({ headSha: SHA_B }, HELP), DUE - MIN);
    assert.equal(p.wait, "gate-missing");
    assert.ok(!p.actions.some((a) => a.type === "wait"));
  });

  it("前の版が止めた PR（回数なし）も、動かし直しを始める", () => {
    const p = plan(waiting(), observed({ behind: false }, HELP), WAITED);
    assert.equal(updates(p)[0]?.retry?.tries, 1);
    assert.equal(p.wait, "gate-missing");
  });

  it("人が解いた後は、人待ちを出し直さず、動かし直しは続ける", () => {
    const released = {
      ...waiting("gate-missing", WAITED),
      updateRequested: requested({ tries: GATE_RETRY_TELL + 1 }),
    };
    const p = plan(released, observed({ behind: false }), DUE + gateRetryMs(GATE_RETRY_TELL + 1));
    assert.equal(p.wait, null);
    assert.equal(updates(p).length, 1);
  });

  it("開き直しの人待ち（reopened）は、門のチェックがそろっていても解かない", () => {
    const p = plan(waiting("reopened"), observed({ gateMissing: [] }, HELP), WAITED);
    assert.equal(p.wait, "reopened");
  });
});

describe("draft（Ready の前）", () => {
  const readies = (p: Plan) => p.actions.filter((a) => a.type === "ready");

  it("欠けている間は Ready にせず、付けば Ready にする", () => {
    const missing = plan(ledger(), observed({ draft: true }), DUE - MIN);
    assert.deepEqual(readies(missing), []);
    assert.ok(missing.nextAt !== null && missing.nextAt <= DUE);
    assert.equal(
      readies(plan(ledger(), observed({ draft: true, gateMissing: [] }), DUE)).length,
      1,
    );
    const { gateMissing: _, ...unknown } = pull({ draft: true });
    const p = plan(ledger(), { ...observed(), pull: unknown }, DUE);
    assert.equal(readies(p).length, 1, "覚えていない門は待たない");
  });

  it("過ぎたら、draft でも頭を替えるよう頼む。同じ回数で人待ちになり、付けば解けて Ready になる", () => {
    let now = DUE;
    let current = ledger();
    for (let n = 1; n <= GATE_RETRY_TELL + 1; n++) {
      const head = n === 1 ? {} : freshAt(now - GATE_MISSING_MS, `${n}`.repeat(40));
      const p = plan(current, observed({ ...head, draft: true }), now);
      assert.equal(updates(p)[0]?.retry?.tries, n);
      assert.equal(p.wait, n > GATE_RETRY_TELL ? "gate-missing" : null, `${n} 回め`);
      assert.deepEqual(readies(p), []);
      current = applyPlan(current, p.actions, now);
      now += gateRetryMs(n);
    }
    const labels = [...WORKING, LABELS.help];
    const p = plan(current, observed({ draft: true, gateMissing: [] }, labels), now);
    assert.equal(p.wait, null);
    assert.equal(readies(p).length, 1);
  });

  it("列から外れた記録が残っていても、取り込みは門のためだけに頼む", () => {
    const left = { draft: true, queueLeft: true } as const;
    assert.equal(updates(plan(ledger(), observed(left), DUE))[0]?.retry?.tries, 1);
    assert.deepEqual(updates(plan(ledger(), observed({ ...left, gateMissing: [] }), DUE)), []);
  });
});

describe("頼まないとき", () => {
  const cases: [string, Partial<ObservedPull>][] = [
    ["draft が列のテストで落ちていた", { draft: true, queueLeft: true, queueFailed: true }],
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
    ...["check", "pr-title"].map((name) => ({
      name,
      status: "completed",
      conclusion: "success",
      app: { slug: "github-actions" },
    })),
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
    assert.equal(needsBehindRead(pull({ draft: true })), true);
    const left = { draft: true, queueLeft: true, gateMissing: [] };
    assert.equal(needsBehindRead(pull(left)), false, "列から外れた扱いは Ready の後だけ");
  });
});
