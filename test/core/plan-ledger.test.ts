/** plan の台帳を書き換える関数（src/director/core/plan-ledger.ts） */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { initialState } from "../../src/director/core/gate.ts";
import {
  alive,
  applyPlan,
  awaitingFire,
  claimed,
  DEFAULT_COALESCE_MS,
  DEFAULT_CONFLICT_RECHECK_MS,
  emptyLedger,
  finished,
  fireGaveUp,
  fired,
  heldByAi,
  liftRuns,
  ownerOfRun,
  planOne,
  planSettings,
  recalled,
  startOf,
  waiting,
} from "../../src/director/core/plan-ledger.ts";
import {
  plan,
  type Ledger,
  type PlanAction,
  type RunRow,
  type WaitRow,
} from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { MAX_FIRE_WAIT_MS, OUTSIDE_DEADLINE_MS } from "../../src/flow/core/rules.ts";
import type { Observed, ObservedPull } from "../../src/github/core/observe.ts";

const T0 = Date.UTC(2026, 11, 16, 0, 0, 0);
const MIN = 60_000;
const ISSUE = 7;

const observed = (o: Partial<Observed> = {}): Observed => ({
  issue: ISSUE,
  open: true,
  closedAt: null,
  labels: [LABELS.implement],
  assignees: [],
  status: null,
  fields: {},
  pull: null,
  ...o,
});

const runRow = (o: Partial<RunRow> & Pick<RunRow, "run" | "job">): RunRow => ({
  owner: null,
  pr: null,
  sha: null,
  requestedAt: T0,
  firedAt: null,
  claimedAt: null,
  aliveAt: null,
  end: null,
  endedAt: null,
  madePr: null,
  ...o,
});

const waitRow = (o: Partial<WaitRow> = {}): WaitRow => ({
  reason: "missing",
  since: T0,
  labelWrittenAt: T0,
  releasedAt: null,
  labelClearedAt: null,
  run: 1,
  sha: null,
  toldAt: null,
  ...o,
});

const withRuns = (...runs: RunRow[]): Ledger => ({ ...emptyLedger(ISSUE), runs });

describe("設定", () => {
  it("plan の設定は、読めない値なら既定", () => {
    assert.deepEqual(planSettings({}), {
      coalesceMs: DEFAULT_COALESCE_MS,
      readsPerHour: null,
      conflictRecheckMs: DEFAULT_CONFLICT_RECHECK_MS,
      autoRefine: false,
      autoPickPerDay: null,
      overlapGate: true,
      stage: "standard",
    });
    assert.deepEqual(
      planSettings({
        PLAN_COALESCE_MS: "500",
        PLAN_READS_PER_HOUR: "10",
        PLAN_AUTO_REFINE: "true",
      }),
      {
        coalesceMs: 500,
        readsPerHour: 10,
        conflictRecheckMs: DEFAULT_CONFLICT_RECHECK_MS,
        autoRefine: true,
        autoPickPerDay: null,
        overlapGate: true,
        stage: "standard",
      },
    );
    // 入・切は true だけが入（前の書き方の 1 は切。配りの段で止まる）
    assert.equal(planSettings({ PLAN_AUTO_REFINE: "1" }).autoRefine, false);
    assert.equal(planSettings({ PLAN_COALESCE_MS: "-1" }).coalesceMs, DEFAULT_COALESCE_MS);
    assert.equal(planSettings({ PLAN_READS_PER_HOUR: "0" }).readsPerHour, 1);
    assert.equal(planSettings({ PLAN_READS_PER_HOUR: "many" }).readsPerHour, null);
    // 重なりの関門は既定で入。false だけが切
    assert.equal(planSettings({ PLAN_OVERLAP_GATE: "false" }).overlapGate, false);
    assert.equal(planSettings({ PLAN_OVERLAP_GATE: "0" }).overlapGate, true);
  });
});

describe("applyPlan（plan の台帳に書くことを、そのまま当てる）", () => {
  it("起動を頼むと回の行ができ、次の見直しは実装中と読み、2 度起動しない", () => {
    const p = plan(emptyLedger(ISSUE), observed(), T0);
    assert.equal(p.actions.filter((a) => a.type === "fire").length, 1);
    const next = applyPlan(emptyLedger(ISSUE), p.actions, T0, "someone");
    assert.deepEqual(next.runs, [
      runRow({ run: 1, job: "implement", owner: "someone", bodyOnly: false, conflictOnly: false }),
    ]);
    const again = plan(next, observed(), T0 + MIN);
    assert.equal(again.phase, "implementing");
    assert.equal(again.actions.filter((a) => a.type === "fire").length, 0);
  });

  it("人待ちに入る・知らせる・解く・頭の commit を見る・閉じる", () => {
    let l = applyPlan(
      emptyLedger(ISSUE),
      [
        { type: "wait", issue: ISSUE, reason: "missing", labelWritten: true, run: 1, sha: null },
        { type: "tell", issue: ISSUE, missing: ["next:implement"] },
      ],
      T0,
    );
    assert.equal(waiting(l), true);
    assert.deepEqual(l.waits[0], {
      reason: "missing",
      since: T0,
      labelWrittenAt: T0,
      releasedAt: null,
      labelClearedAt: null,
      run: 1,
      sha: null,
      toldAt: T0,
    });
    l = applyPlan(l, [{ type: "unwait", issue: ISSUE, labelCleared: true }], T0 + MIN);
    assert.equal(waiting(l), false);
    assert.equal(l.waits[0].releasedAt, T0 + MIN);
    assert.equal(l.waits[0].labelClearedAt, T0 + MIN);
    l = applyPlan(l, [{ type: "see-head", issue: ISSUE, pr: 3, sha: "a" }], T0 + 2 * MIN);
    l = applyPlan(l, [{ type: "see-head", issue: ISSUE, pr: 3, sha: "a" }], T0 + 3 * MIN);
    assert.deepEqual(l.heads, [{ pr: 3, sha: "a", firstSeenAt: T0 + 2 * MIN }]);
    l = applyPlan(l, [{ type: "close", issue: ISSUE }], T0 + 4 * MIN);
    assert.equal(l.closedAt, T0 + 4 * MIN);
  });

  it("理由のラベルをまだ書けていない人待ちは、書いた時刻を空のままにする", () => {
    const l = applyPlan(
      emptyLedger(ISSUE),
      [{ type: "wait", issue: ISSUE, reason: "missing", labelWritten: false, run: 1, sha: null }],
      T0,
    );
    assert.deepEqual(l.waits, [waitRow({ labelWrittenAt: null })]);
  });

  it("ラベルをまだ外せていない人待ちは、解いた時刻だけが入る", () => {
    const l = applyPlan(
      { ...emptyLedger(ISSUE), waits: [waitRow()] },
      [{ type: "unwait", issue: ISSUE, labelCleared: false }],
      T0 + MIN,
    );
    assert.deepEqual(l.waits, [waitRow({ releasedAt: T0 + MIN })]);
  });

  describe("今の人待ちが無ければ、解いても知らせても台帳は変わらない", () => {
    const ledgers: [string, Ledger][] = [
      ["人待ちの行が無い", emptyLedger(ISSUE)],
      ["もう解いた", { ...emptyLedger(ISSUE), waits: [waitRow({ releasedAt: T0 + MIN })] }],
      [
        "閉じた時刻以前の行だけ",
        {
          ...emptyLedger(ISSUE),
          waits: [waitRow(), waitRow({ since: T0 + MIN })],
          closedAt: T0 + MIN,
        },
      ],
    ];
    const actions: PlanAction[] = [
      { type: "unwait", issue: ISSUE, labelCleared: true },
      { type: "tell", issue: ISSUE, missing: ["next:implement"] },
    ];
    for (const [name, ledger] of ledgers) {
      for (const action of actions) {
        it(`${action.type}: ${name}`, () => {
          assert.deepEqual(applyPlan(ledger, [action], T0 + 2 * MIN), ledger);
        });
      }
    }
  });

  it("ラベルを外し終えた時刻は、同じ時刻に入って解けた、まだ外していない人待ちだけに入る", () => {
    const target = waitRow({ releasedAt: T0 + MIN });
    const others = [
      waitRow({ since: T0 - MIN, releasedAt: T0 + MIN }),
      waitRow(),
      waitRow({ releasedAt: T0 + MIN, labelClearedAt: T0 + 2 * MIN }),
    ];
    const l = applyPlan(
      { ...emptyLedger(ISSUE), waits: [target, ...others] },
      [{ type: "label-cleared", issue: ISSUE, since: T0 }],
      T0 + 3 * MIN,
    );
    assert.deepEqual(l.waits, [{ ...target, labelClearedAt: T0 + 3 * MIN }, ...others]);
  });

  it("回を終える・PR を結ぶ。終わった回は書き直さない", () => {
    let l = withRuns(runRow({ run: 1, job: "implement", firedAt: T0 }));
    l = applyPlan(
      l,
      [
        { type: "end-run", issue: ISSUE, run: 1, end: "stopped", at: T0 + MIN },
        { type: "stop-run", issue: ISSUE, run: 1 },
        { type: "end-run", issue: ISSUE, run: 1, end: "expired", at: T0 + 2 * MIN },
        { type: "bind-pr", issue: ISSUE, run: 1, pr: 5 },
      ],
      T0 + 3 * MIN,
    );
    assert.equal(l.runs[0].end, "stopped");
    assert.equal(l.runs[0].endedAt, T0 + MIN);
    assert.equal(l.runs[0].madePr, 5);
  });

  describe("GitHub に書くことと stop-run は、行の入った台帳を変えない", () => {
    const filled: Ledger = {
      ...withRuns(runRow({ run: 1, job: "implement", firedAt: T0, claimedAt: T0 })),
      waits: [
        {
          reason: "missing",
          since: T0,
          labelWrittenAt: T0,
          releasedAt: null,
          labelClearedAt: null,
          run: 1,
          sha: "a",
          toldAt: null,
        },
      ],
      heads: [{ pr: 1, sha: "a", firstSeenAt: T0 }],
    };
    const cases: PlanAction[] = [
      { type: "labels", issue: ISSUE, add: [LABELS.working], remove: [LABELS.implement] },
      { type: "ready", issue: ISSUE, pr: 1, sha: "a", review: false },
      { type: "field", issue: ISSUE, field: "Priority", value: "P1" },
      { type: "stop-run", issue: ISSUE, run: 1 },
    ];
    for (const action of cases) {
      it(action.type, () => {
        assert.deepEqual(applyPlan(filled, [action], T0 + MIN), filled);
      });
    }
  });
});

describe("回の行（GitHub から読めないこと）", () => {
  it("起動した・あきらめた: 起動を待っている回だけ", () => {
    const l = withRuns(runRow({ run: 1, job: "implement" }));
    assert.equal(awaitingFire(l, 1, "implement"), true);
    assert.equal(awaitingFire(l, 1, "fix"), false, "仕事が違う");
    assert.equal(fired(l, 1, "implement", T0 + 1).runs[0].firedAt, T0 + 1);
    const failed = fireGaveUp(l, 1, "implement", T0 + 2);
    assert.equal(failed.runs[0].end, "fire-failed");
    assert.equal(awaitingFire(failed, 1, "implement"), false);
    assert.equal(fireGaveUp(failed, 1, "implement", T0 + 3), failed, "2 度は終えない");
  });

  it("起動をあきらめた回は、次の見直しで人待ち（起動の失敗）", () => {
    const l = fireGaveUp(withRuns(runRow({ run: 1, job: "implement" })), 1, "implement", T0 + MIN);
    const p = plan(l, observed(), T0 + 2 * MIN);
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "fire-failed");
  });

  it("起動の結果が届かないまま上限を過ぎた回も、起動の失敗", () => {
    const l = withRuns(runRow({ run: 1, job: "implement" }));
    const p = plan(l, observed(), T0 + MAX_FIRE_WAIT_MS);
    assert.ok(p.actions.some((a) => a.type === "end-run" && a.end === "fire-failed"));
  });

  it("取れるのは、いちばん新しい回で、まだ終わらず取られていないときだけ", () => {
    const l = withRuns(
      runRow({ run: 1, job: "implement", end: "expired", endedAt: T0 }),
      runRow({ run: 2, job: "implement" }),
    );
    assert.equal(claimed(l, 1, T0), null, "古い回");
    const got = claimed(l, 2, T0 + MIN);
    assert.ok(got);
    assert.equal(got.job, "implement");
    assert.equal(got.ledger.runs[1].claimedAt, T0 + MIN);
    assert.equal(got.ledger.runs[1].firedAt, T0 + MIN, "起動の結果より先に取った");
    assert.equal(claimed(got.ledger, 2, T0 + 2 * MIN), null, "2 度は取れない");
  });

  it("生存は、取った回で終わっていないときだけ進む", () => {
    const l = withRuns(runRow({ run: 1, job: "implement", firedAt: T0, claimedAt: T0 }));
    assert.equal(alive(l, 1, T0 + MIN).runs[0].aliveAt, T0 + MIN);
    assert.equal(alive(alive(l, 1, T0 + 2 * MIN), 1, T0 + MIN).runs[0].aliveAt, T0 + 2 * MIN);
    const stopped = withRuns(runRow({ run: 1, job: "implement", claimedAt: T0, end: "stopped" }));
    assert.equal(alive(stopped, 1, T0 + MIN), stopped);
  });

  it("終わりは、終わっていない、いちばん新しい回だけ受ける", () => {
    const l = withRuns(runRow({ run: 1, job: "implement", claimedAt: T0 }));
    const done = finished(l, 1, "pr-created", T0 + MIN);
    assert.equal(done.stale, false);
    assert.equal(done.ledger.runs[0].end, "pr-created");
    assert.equal(finished(done.ledger, 1, "pr-created", T0 + 2 * MIN).stale, true);
    const stopped = withRuns(runRow({ run: 1, job: "implement", end: "stopped" }));
    assert.equal(finished(stopped, 1, "failed", T0).stale, true, "止めた回");
  });

  it("/owner: 止めた回・終わった回・古い回は stale", () => {
    const active = withRuns(runRow({ run: 1, job: "implement", claimedAt: T0 }));
    assert.equal(ownerOfRun(null, active), "unknown");
    assert.equal(ownerOfRun({ run: 1, outcome: null }, active), "current");
    assert.equal(ownerOfRun({ run: 1, outcome: "pr-created" }, active), "stale");
    const stopped = withRuns(runRow({ run: 1, job: "implement", claimedAt: T0, end: "stopped" }));
    assert.equal(ownerOfRun({ run: 1, outcome: null }, stopped), "stale");
    const newer = withRuns(
      runRow({ run: 1, job: "implement", claimedAt: T0 }),
      runRow({ run: 2, job: "fix" }),
    );
    assert.equal(ownerOfRun({ run: 1, outcome: null }, newer), "stale");
  });

  it("台帳に無い回: 起動を待たず、終わりを受けず、/owner は stale", () => {
    const l = withRuns(runRow({ run: 1, job: "implement", claimedAt: T0 }));
    assert.equal(awaitingFire(l, 2, "implement"), false);
    const done = finished(l, 2, "pr-created", T0 + MIN);
    assert.equal(done.stale, true);
    assert.equal(done.ledger, l);
    assert.equal(ownerOfRun({ run: 2, outcome: null }, l), "stale");
    // 回が 1 つも無い台帳では、0 が「いちばん新しい回」と同じ番号になる
    const none = emptyLedger(ISSUE);
    assert.deepEqual(finished(none, 0, "pr-created", T0), { ledger: none, stale: true });
    assert.equal(ownerOfRun({ run: 0, outcome: null }, none), "stale");
  });

  it("起動する回は、台帳を作る前に使っていた回の番号より上にする", () => {
    const p = plan(emptyLedger(ISSUE), observed(), T0);
    const lifted = liftRuns(p, 4);
    const fire = lifted.actions.find((a) => a.type === "fire");
    assert.equal(fire?.type === "fire" ? fire.run : null, 5);
    assert.equal(liftRuns(p, 0), p);
  });
});

describe("planOne（関門を含めて 1 つの Issue を決める）", () => {
  const busy = (issue: number) => ({ ...initialState(issue), turn: "ai" as const });

  it("枠に空きがあれば起動し、埋まっていれば待ちのまま", () => {
    const free = planOne(emptyLedger(ISSUE), observed(), T0, { others: [], waitingSince: T0 });
    assert.ok(free.actions.some((a) => a.type === "fire"));
    const full = planOne(emptyLedger(ISSUE), observed(), T0, {
      others: [busy(1), busy(2), busy(3)],
      waitingSince: T0,
    });
    assert.equal(full.phase, "implement-wait");
    assert.ok(!full.actions.some((a) => a.type === "fire"));
  });

  it("先に待っている Issue があれば、後から待った Issue は起動しない（待ちの順は台帳の時刻）", () => {
    const earlier = { ...initialState(1), turn: "waiting" as const, waitingSince: T0 - MIN };
    const others = [busy(2), busy(3), earlier];
    const p = planOne(emptyLedger(ISSUE), observed(), T0, {
      others,
      waitingSince: T0,
      limits: {
        perOwner: 3,
        total: null,
      },
    });
    assert.ok(!p.actions.some((a) => a.type === "fire"));
    const first = planOne(emptyLedger(ISSUE), observed(), T0, {
      others,
      waitingSince: T0 - 2 * MIN,
    });
    assert.ok(
      first.actions.some((a) => a.type === "fire"),
      "自分のほうが先に待っていた",
    );
  });

  it("人ごとの枠: ほかの人の作業中は数えない", () => {
    const owners = new Map<number, string | null>([
      [1, "a"],
      [2, "a"],
      [3, "a"],
      [ISSUE, "b"],
    ]);
    const p = planOne(emptyLedger(ISSUE), observed(), T0, {
      others: [busy(1), busy(2), busy(3)],
      waitingSince: T0,
      owners,
    });
    assert.ok(p.actions.some((a) => a.type === "fire"));
  });

  it("リファインメントと実装の枠を分ける（Issue #204）", () => {
    const split = { perOwner: 3, total: null, refinePerOwner: { priority: 3, scope: 3 } };
    const refining = (issue: number) => ({ ...busy(issue), work: "refine" as const });
    const refineObs = observed({ labels: [LABELS.refine] });
    // 実装の枠が埋まっていても、リファインメントの待ちは起動する
    const implFull = [busy(1), busy(2), busy(3)];
    const r = planOne(emptyLedger(ISSUE), refineObs, T0, {
      others: implFull,
      waitingSince: T0,
      limits: split,
    });
    assert.ok(r.actions.some((a) => a.type === "fire" && a.job === "refine"));
    // 分けない（refinePerOwner 無し）なら待つ
    const one = planOne(emptyLedger(ISSUE), refineObs, T0, {
      others: implFull,
      waitingSince: T0,
      limits: {
        perOwner: 3,
        total: null,
      },
    });
    assert.equal(one.phase, "refine-wait");
    assert.ok(!one.actions.some((a) => a.type === "fire"));
    // リファインメントが 3 本動いていれば、4 本めのリファインメントは待ち、実装は起動する
    const refineFull = [refining(1), refining(2), refining(3)];
    const fourth = planOne(emptyLedger(ISSUE), refineObs, T0, {
      others: refineFull,
      waitingSince: T0,
      limits: split,
    });
    assert.ok(!fourth.actions.some((a) => a.type === "fire"));
    const impl = planOne(emptyLedger(ISSUE), observed(), T0, {
      others: refineFull,
      waitingSince: T0,
      limits: split,
    });
    assert.ok(impl.actions.some((a) => a.type === "fire" && a.job === "implement"));
    // 全体の上限は合わせて数える
    const total = planOne(emptyLedger(ISSUE), refineObs, T0, {
      others: implFull,
      waitingSince: T0,
      limits: {
        ...split,
        total: 3,
      },
    });
    assert.ok(!total.actions.some((a) => a.type === "fire"));
  });
});

describe("AI がその Issue を進めているか（heldByAi）", () => {
  const made = runRow({ run: 1, job: "implement", end: "pr-created" });
  const cases: [string, RunRow[], number | null, string | null, boolean][] = [
    ["回が無い", [], null, "implement-wait", false],
    [
      "整えの回が動いている",
      [runRow({ run: 1, job: "refine", end: null })],
      null,
      "refining",
      true,
    ],
    [
      "整えだけ終わった",
      [runRow({ run: 1, job: "refine", end: "refined" })],
      null,
      "implement-wait",
      false,
    ],
    ["実装が終わって PR を待つ", [made], null, "review-wait", true],
    ["実装の後の人待ち", [made], null, "human-wait", true],
    ["人が引き取った", [made], null, "human-driven", false],
    [
      "引き取った後に、落ちた rereview の行が開いたまま残る",
      [
        made,
        runRow({ run: 2, job: "rereview", end: null }),
        runRow({ run: 3, job: "fix", end: "fixed" }),
      ],
      null,
      "human-driven",
      false,
    ],
    ["閉じて開き直した前のまとまりの回は数えない", [made], T0 + MIN, "implement-wait", false],
    [
      "取られる前に引き上げた実装の回は数えない",
      [runRow({ run: 1, job: "implement", end: "stopped", recalled: true })],
      null,
      "implement-wait",
      false,
    ],
  ];
  for (const [name, runs, closedAt, phase, held] of cases) {
    it(name, () => {
      assert.equal(heldByAi({ ...emptyLedger(ISSUE), runs, closedAt }, phase), held);
    });
  }
});

describe("取られていない回の引き上げ", () => {
  const AT = T0 + MIN;

  it("いちばん新しい、終わりも取りもしていない回だけを、stopped で終える", () => {
    const last = runRow({ run: 2, job: "fix", firedAt: T0 });
    const got = recalled(withRuns(runRow({ run: 1, job: "implement", end: "blocked" }), last), AT);
    assert.equal(got?.run, 2);
    assert.deepEqual(got?.ledger.runs[1], {
      ...last,
      end: "stopped",
      endedAt: AT,
      recalled: true,
    });
    assert.equal(got?.ledger.runs[0]?.recalled, undefined);
    for (const o of [{ claimedAt: T0 }, { end: "expired" as const }])
      assert.equal(recalled(withRuns(runRow({ run: 1, job: "fix", ...o })), AT), null);
    assert.equal(recalled(emptyLedger(ISSUE), AT), null);
  });

  it("引き上げた回の後の実装を、このまとまりの最初の回と数える", () => {
    const first = runRow({ run: 1, job: "implement", end: "stopped", recalled: true });
    const next = runRow({ run: 2, job: "implement", requestedAt: AT });
    assert.deepEqual(startOf(withRuns(first, next)), { opens: true, implements: true });
  });

  it("引き上げた起こし直しは数えず、期限が過ぎたらもう一度起こす", () => {
    const idle = { state: "pending", failedAt: null } as unknown as ObservedPull["ci"];
    const pull: ObservedPull = {
      number: 51,
      state: "open",
      draft: true,
      headSha: "s1",
      closedAt: null,
      ci: idle,
      review: idle,
      changesRequestedAt: null,
      conflict: false,
      reopenedAt: null,
      conflictPending: false,
      queueFailed: false,
      queueLeft: false,
      behind: false,
    };
    const made = runRow({ run: 1, job: "implement", end: "pr-created", madePr: pull.number });
    const asked = { run: 2, job: "rereview", pr: pull.number, sha: pull.headSha } as const;
    const decide = (o: Partial<RunRow>) => {
      const ledger: Ledger = {
        ...withRuns(made, runRow({ ...asked, end: "stopped", endedAt: T0, ...o })),
        heads: [{ pr: pull.number, sha: pull.headSha, firstSeenAt: T0 }],
      };
      const p = plan(ledger, observed({ pull }), T0 + OUTSIDE_DEADLINE_MS);
      return [p.wait, p.actions.find((a) => a.type === "fire")?.job];
    };
    assert.deepEqual(decide({ recalled: true }), [null, "rereview"]);
    assert.deepEqual(decide({}), ["expired", undefined]);
  });
});
