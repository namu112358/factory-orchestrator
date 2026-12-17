/**
 * 「今の姿を読んで決める」形の場面の表（Issue #133）。どの場面も、台帳と今の姿を作って plan を呼び、状態の名前とすることを確かめる。
 * 時間の進む場面は、plan のすること（台帳と GitHub への書き込み）を当てた後の姿で、plan を順に呼ぶ。
 * plan には場面ごとの枝を足していない（src/core/plan.ts の先頭の「決め方」だけで通す）。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  type HeadRow,
  type Ledger,
  plan,
  type Plan,
  type PlanAction,
  planAll,
  type RunRow,
  type WaitRow,
} from "../../src/core/plan.ts";
import type { Check, Observed, ObservedPull } from "../../src/core/observe.ts";
import { LABELS } from "../../src/core/labels.ts";
import {
  AI_DEADLINE_MS,
  MAX_FIRE_WAIT_MS,
  OUTSIDE_DEADLINE_MS,
  START_DEADLINE_MS,
} from "../../src/core/rules.ts";

const T0 = Date.UTC(2026, 11, 16, 0, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const ISSUE = 7;

const check = (state: Check["state"], completedAt: number | null = null): Check => ({
  state,
  completedAt,
});
const PASS = (at: number) => check("success", at);
const FAIL = (at: number) => check("failure", at);
const PENDING = check("pending");

/** 合図（人が付ける status:ready と implement:auto）と、係の status:in-progress */
const GO = [LABELS.ready, LABELS.auto];
const WORKING = [...GO, LABELS.inProgress];

function pull(o: Partial<ObservedPull> = {}): ObservedPull {
  return {
    number: 20,
    state: "open",
    draft: true,
    headSha: "a1",
    closedAt: null,
    ci: PENDING,
    review: PENDING,
    changesRequestedAt: null,
    conflict: false,
    reopenedAt: null,
    conflictPending: false,
    queueFailed: false,
    ...o,
  };
}

function observed(o: Partial<Observed> = {}): Observed {
  return {
    issue: ISSUE,
    open: true,
    closedAt: null,
    labels: [],
    assignees: [],
    status: null,
    fields: {},
    pull: null,
    ...o,
  };
}

function run(o: Partial<RunRow> & Pick<RunRow, "run" | "job">): RunRow {
  return {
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
  };
}

function waitRow(o: Partial<WaitRow> & Pick<WaitRow, "reason" | "since">): WaitRow {
  return {
    labelWrittenAt: o.since + MIN,
    releasedAt: null,
    labelClearedAt: o.releasedAt ?? null,
    run: null,
    sha: null,
    toldAt: null,
    ...o,
  };
}

const ledger = (
  runs: RunRow[] = [],
  waits: WaitRow[] = [],
  o: { heads?: HeadRow[]; closedAt?: number | null } = {},
): Ledger => ({
  issue: ISSUE,
  runs,
  waits,
  heads: o.heads ?? [{ pr: 20, sha: "a1", firstSeenAt: T0 + 30 * MIN }],
  closedAt: o.closedAt ?? null,
});

/** 実装の回が PR を作って終えた台帳（係の PR） */
const implemented = (at = T0): RunRow =>
  run({
    run: 1,
    job: "implement",
    requestedAt: at,
    end: "pr-created",
    endedAt: at + 30 * MIN,
    madePr: 20,
  });

const types = (p: Plan) => p.actions.map((a) => a.type);
const fires = (p: Plan) => p.actions.filter((a) => a.type === "fire");
const firstOf = <K extends PlanAction["type"]>(p: Plan, type: K) =>
  p.actions.find((a): a is Extract<PlanAction, { type: K }> => a.type === type);

/** plan のすることのうち、GitHub への書き込みを当てた後の姿（ラベル・ステータス・Ready） */
function afterWrites(o: Observed, p: Plan): Observed {
  let labels = [...o.labels];
  let status = o.status;
  let pr = o.pull;
  for (const a of p.actions) {
    if (a.type === "labels") labels = [...labels.filter((l) => !a.remove.includes(l)), ...a.add];
    if (a.type === "status") status = { name: a.name, category: a.category };
    if (a.type === "ready" && pr) pr = { ...pr, draft: false };
  }
  return { ...o, labels, status, pull: pr };
}

/** plan のすることのうち、台帳への書き込みを当てた後の台帳（係がラベルを書き終えた時刻も、その時刻にする） */
function afterLedger(l: Ledger, p: Plan, now: number): Ledger {
  let runs = [...l.runs];
  let waits = [...l.waits];
  let heads = [...l.heads];
  let closedAt = l.closedAt;
  for (const a of p.actions) {
    if (a.type === "fire") {
      runs.push(
        run({
          run: a.run,
          job: a.job,
          pr: a.pr,
          sha: a.sha,
          requestedAt: now,
          firedAt: now,
          claimedAt: null,
        }),
      );
    }
    if (a.type === "end-run")
      runs = runs.map((r) => (r.run === a.run ? { ...r, end: a.end, endedAt: a.at } : r));
    if (a.type === "bind-pr")
      runs = runs.map((r) => (r.run === a.run ? { ...r, madePr: a.pr } : r));
    // 人待ちを解き、係が理由のラベルを外し終えた（書き込みを当てた）
    if (a.type === "unwait")
      waits = waits.map((w) =>
        w.releasedAt === null ? { ...w, releasedAt: now, labelClearedAt: now } : w,
      );
    if (a.type === "wait") {
      waits.push(
        waitRow({ reason: a.reason, since: now, labelWrittenAt: now, run: a.run, sha: a.sha }),
      );
    }
    if (a.type === "tell")
      waits = waits.map((w) => (w.releasedAt === null ? { ...w, toldAt: now } : w));
    if (a.type === "see-head") heads.push({ pr: a.pr, sha: a.sha, firstSeenAt: now });
    if (a.type === "close") closedAt = now;
  }
  return { ...l, runs, waits, heads, closedAt };
}

/** 1 回見直して、すべて書いた後の台帳と姿 */
function step(l: Ledger, o: Observed, now: number) {
  const p = plan(l, o, now);
  return { p, ledger: afterLedger(l, p, now), observed: afterWrites(o, p) };
}

describe("場面の表 R（今の決まりでは戻れない・戻り先を誤る）", () => {
  it("R1: チェックの取り消しで人待ち → 人が流し直して両方が通った → Approve 待ち。needs:help を外し、Ready を頼む", () => {
    const l = ledger(
      [implemented()],
      [waitRow({ reason: "check-halted", since: T0 + HOUR, sha: "a1" })],
    );
    const o = observed({
      labels: [...GO, LABELS.help],
      pull: pull({ ci: PASS(T0 + 2 * HOUR), review: PASS(T0 + 2 * HOUR + MIN) }),
    });
    const p = plan(l, o, T0 + 3 * HOUR);
    assert.equal(p.phase, "approve-wait");
    assert.deepEqual(fires(p), []);
    assert.ok(types(p).includes("unwait"));
    assert.deepEqual(firstOf(p, "ready"), { type: "ready", issue: ISSUE, pr: 20, sha: "a1" });
    assert.deepEqual(firstOf(p, "labels"), {
      type: "labels",
      issue: ISSUE,
      add: [LABELS.inProgress],
      remove: [LABELS.help],
    });
  });

  it("R1: 取り消しのまま・流し直してまだ結果が出ていない → 人待ちのまま（通るまで係は解かない）", () => {
    const l = ledger(
      [implemented()],
      [waitRow({ reason: "check-halted", since: T0 + HOUR, sha: "a1" })],
    );
    const labels = [...GO, LABELS.help];
    const halted = observed({
      labels,
      pull: pull({ ci: check("cancelled", T0 + HOUR), review: PASS(T0) }),
    });
    const rerun = observed({ labels, pull: pull({ review: PASS(T0) }) });
    for (const o of [halted, rerun]) {
      const p = plan(l, o, T0 + 2 * HOUR);
      assert.equal(p.phase, "human-wait");
      assert.equal(p.wait, "check-halted");
      assert.deepEqual(p.actions, []);
    }
  });

  for (const [name, runs, reason] of [
    [
      "直しの上限",
      [
        implemented(),
        ...[2, 3, 4].map((n) =>
          run({ run: n, job: "fix", pr: 20, sha: `f${n}`, end: "fixed", endedAt: T0 + n * HOUR }),
        ),
      ],
      "fix-limit",
    ],
    [
      "起動の失敗",
      [
        implemented(),
        run({ run: 2, job: "fix", pr: 20, sha: "a1", end: "fire-failed", endedAt: T0 + 2 * HOUR }),
      ],
      "fire-failed",
    ],
    [
      "Routine の失敗",
      [
        implemented(),
        run({ run: 2, job: "fix", pr: 20, sha: "a1", end: "failed", endedAt: T0 + 2 * HOUR }),
      ],
      "routine-failed",
    ],
  ] as const) {
    it(`R2: ${name}で人待ち → 人が手で直して両方が通った → Approve 待ち。needs:help を外す`, () => {
      const l = ledger([...runs], [waitRow({ reason, since: T0 + 5 * HOUR, run: 2, sha: "a1" })]);
      const o = observed({
        labels: [...GO, LABELS.help],
        pull: pull({ headSha: "b2", ci: PASS(T0 + 6 * HOUR), review: PASS(T0 + 6 * HOUR) }),
      });
      const p = plan(l, o, T0 + 7 * HOUR);
      assert.equal(p.phase, "approve-wait");
      assert.deepEqual(fires(p), []);
      assert.ok(types(p).includes("unwait"));
      assert.ok(types(p).includes("ready"));
      assert.deepEqual(firstOf(p, "labels"), {
        type: "labels",
        issue: ISSUE,
        add: [LABELS.inProgress],
        remove: [LABELS.help],
      });
    });
  }

  it("R2: 人待ちに入る前に、人が直して通っていた（台帳に人待ちが無い）→ 人待ちを出さずに Approve 待ち", () => {
    const l = ledger([
      implemented(),
      run({ run: 2, job: "fix", pr: 20, sha: "a1", end: "failed", endedAt: T0 + 2 * HOUR }),
    ]);
    const o = observed({
      labels: WORKING,
      pull: pull({ headSha: "b2", ci: PASS(T0 + 3 * HOUR), review: PASS(T0 + 3 * HOUR) }),
    });
    const p = plan(l, o, T0 + 4 * HOUR);
    assert.equal(p.phase, "approve-wait");
    assert.ok(!types(p).includes("wait"));
  });

  it("R3: PR が通っているのに、人が needs:help を外した → Approve 待ち。起動しない。needs:help は付け直さない", () => {
    for (const reason of ["human", "answer", "expired"] as const) {
      const l = ledger([implemented()], [waitRow({ reason, since: T0 + 3 * HOUR, sha: "a1" })]);
      const o = observed({
        labels: GO,
        pull: pull({ draft: false, ci: PASS(T0 + HOUR), review: PASS(T0 + HOUR) }),
      });
      const p = plan(l, o, T0 + 4 * HOUR);
      assert.equal(p.phase, "approve-wait", reason);
      assert.deepEqual(fires(p), [], reason);
      assert.ok(types(p).includes("unwait"), reason);
      assert.deepEqual(firstOf(p, "labels"), {
        type: "labels",
        issue: ISSUE,
        add: [LABELS.inProgress],
        remove: [],
      });
    }
  });

  it("R4: レビュー待ち・Approve 待ちの PR に、失敗・変更を求めるレビュー → 直しの待ち（関門を通る）", () => {
    const l = ledger([implemented()]);
    const cases: Partial<ObservedPull>[] = [
      { ci: FAIL(T0 + HOUR), review: PENDING },
      { ci: PASS(T0 + HOUR), review: FAIL(T0 + HOUR) },
      {
        draft: false,
        ci: PASS(T0 + HOUR),
        review: PASS(T0 + HOUR),
        changesRequestedAt: T0 + 2 * HOUR,
      },
    ];
    for (const c of cases) {
      const o = observed({ labels: WORKING, pull: pull(c) });
      const full = plan(l, o, T0 + 3 * HOUR, { room: false });
      assert.equal(full.phase, "fix-wait");
      assert.equal(full.job, "fix");
      assert.deepEqual(fires(full), []);
      const open = plan(l, o, T0 + 3 * HOUR, { room: true });
      assert.deepEqual(fires(open), [
        { type: "fire", issue: ISSUE, run: 2, job: "fix", pr: 20, sha: "a1" },
      ]);
    }
  });

  it("R4: 関門は導いた状態で数える（人ごとの枠が埋まっていれば、直しを起動しない）", () => {
    const busy = [11, 12, 13].map((issue) => ({
      ledger: { ...ledger([run({ run: 1, job: "implement" })]), issue },
      observed: observed({ issue, labels: WORKING }),
    }));
    const failing = {
      ledger: ledger([implemented()]),
      observed: observed({ labels: WORKING, pull: pull({ ci: FAIL(T0 + HOUR) }) }),
    };
    const now = T0 + 5 * MIN;
    const plans = planAll([...busy, failing], now);
    assert.deepEqual(
      plans.map((p) => p.phase),
      ["implementing", "implementing", "implementing", "fix-wait"],
    );
    assert.deepEqual(plans.flatMap(fires), []);
    // 1 つが Approve 待ちになれば、空きができる（Approve 待ちは数えない）
    const approved = {
      ledger: { ...ledger([implemented()], [], { heads: [] }), issue: 11 },
      observed: {
        ...busy[0].observed,
        pull: pull({ ci: PASS(now), review: PASS(now) }),
      },
    };
    const next = planAll([approved, busy[1], busy[2], failing], now);
    assert.deepEqual(
      next.map((p) => p.phase),
      ["approve-wait", "implementing", "implementing", "fix-wait"],
    );
    assert.deepEqual(
      next.flatMap(fires).map((a) => a.job),
      ["fix"],
    );
  });

  it("R5: 閉じた PR を人が開き直した → レビュー待ち（通っていれば Approve 待ち）", () => {
    let l = ledger([implemented()]);
    let o = observed({ labels: WORKING, pull: pull({ state: "closed", closedAt: T0 + 2 * HOUR }) });
    const closed = step(l, o, T0 + 3 * HOUR);
    assert.equal(closed.p.phase, "human-wait");
    assert.equal(closed.p.wait, "pr-closed");
    assert.deepEqual(firstOf(closed.p, "labels")?.add, [LABELS.help]);
    l = closed.ledger;
    o = closed.observed;
    const reopened = plan(l, { ...o, pull: pull() }, T0 + 4 * HOUR);
    assert.equal(reopened.phase, "review-wait");
    assert.deepEqual(fires(reopened), []);
    assert.ok(types(reopened).includes("unwait"));
    const passed = plan(l, { ...o, pull: pull({ ci: PASS(T0), review: PASS(T0) }) }, T0 + 4 * HOUR);
    assert.equal(passed.phase, "approve-wait");
  });

  it("R6: 閉じた Issue → 終わり（仕事のまとまりを閉じ、合図を外す）。開き直したら、合図を付け直すまで待つ", () => {
    for (const closedPull of [
      pull({ state: "merged", draft: false, closedAt: T0 + 3 * HOUR }),
      pull({ state: "closed", closedAt: T0 + 3 * HOUR }),
    ]) {
      const closing = step(
        ledger([implemented()]),
        observed({ open: false, labels: WORKING, pull: closedPull }),
        T0 + 4 * HOUR,
      );
      assert.equal(closing.p.phase, "done");
      assert.ok(types(closing.p).includes("close"));
      // 進め方のラベル implement:auto も外す（Issue #155）
      assert.deepEqual(firstOf(closing.p, "labels")?.remove.toSorted(), [
        LABELS.auto,
        LABELS.inProgress,
        LABELS.ready,
      ]);
      // 閉じたままの見直しでは、何もしない
      assert.deepEqual(plan(closing.ledger, closing.observed, T0 + 5 * HOUR).actions, []);
      // 開き直した（合図は外れている）: 起動しない。人が合図を付け直したら、実装の待ち
      const reopened = { ...closing.observed, open: true };
      const idle = plan(closing.ledger, reopened, T0 + 6 * HOUR);
      assert.equal(idle.phase, "human-driven", closedPull.state);
      assert.deepEqual(fires(idle), []);
      const again = plan(closing.ledger, { ...reopened, labels: GO }, T0 + 6 * HOUR);
      assert.equal(again.phase, "implement-wait", closedPull.state);
      assert.deepEqual(
        fires(again).map((a) => a.job),
        ["implement"],
      );
    }
  });

  it("R7: needs:* を外したが合図が足りない → 人待ちのまま。足りないものを 1 回だけ出す（ラベルは付け直さない）", () => {
    const blocked = run({ run: 1, job: "implement", end: "blocked", endedAt: T0 + HOUR });
    const l = ledger([blocked], [waitRow({ reason: "answer", since: T0 + HOUR, run: 1 })]);
    const o = observed({ labels: [LABELS.ready] });
    const s = step(l, o, T0 + 2 * HOUR);
    assert.equal(s.p.phase, "human-wait");
    assert.equal(s.p.wait, "missing");
    assert.deepEqual(firstOf(s.p, "tell"), {
      type: "tell",
      issue: ISSUE,
      missing: ["implement:auto"],
    });
    assert.ok(!types(s.p).includes("labels"));
    assert.deepEqual(fires(s.p), []);
    // もう一度見直しても、知らせは出さない（冪等）
    const again = step(s.ledger, s.observed, T0 + 3 * HOUR);
    assert.equal(again.p.phase, "human-wait");
    assert.deepEqual(again.p.actions, []);
    // 人が implement:auto を付けた → 実装の待ち（問いの答えを持って、実装からやり直す）
    const resumed = plan(again.ledger, { ...again.observed, labels: GO }, T0 + 4 * HOUR);
    assert.equal(resumed.phase, "implement-wait");
    assert.deepEqual(
      fires(resumed).map((a) => a.job),
      ["implement"],
    );
  });

  it("R8: 実装中・レビュー待ちに implement:interactive → 人が進めている。動いている回を降ろす。失敗が来ても起動しない", () => {
    const working = ledger([run({ run: 1, job: "implement" })]);
    const s = step(working, observed({ labels: [...WORKING, LABELS.interactive] }), T0 + 5 * MIN);
    assert.equal(s.p.phase, "human-driven");
    // 係の回が書いた status:in-progress を外す（Issue #147。人が付けた implement:interactive などには触らない）
    assert.deepEqual(s.p.actions, [
      { type: "end-run", issue: ISSUE, run: 1, end: "stopped", at: T0 + 5 * MIN },
      { type: "stop-run", issue: ISSUE, run: 1 },
      { type: "labels", issue: ISSUE, add: [], remove: [LABELS.inProgress] },
    ]);
    assert.deepEqual(plan(s.ledger, s.observed, T0 + 6 * MIN).actions, []);
    const review = observed({
      labels: [...WORKING, LABELS.interactive],
      pull: pull({ ci: FAIL(T0 + HOUR) }),
    });
    const p2 = plan(ledger([implemented()]), review, T0 + 2 * HOUR);
    assert.equal(p2.phase, "human-driven");
    assert.deepEqual(fires(p2), []);
  });

  it("R8: 実装中・レビュー待ちに needs:help → 人待ち（人が止めた）。動いている回を降ろす。失敗が来ても起動しない", () => {
    const s = step(
      ledger([implemented()]),
      observed({ labels: [...WORKING, LABELS.help], pull: pull() }),
      T0 + HOUR,
    );
    assert.equal(s.p.phase, "human-wait");
    assert.equal(s.p.wait, "human");
    // 人が付けたもの（needs:help・status:ready・implement:auto）に触らない。係の回が書いた status:in-progress は外す（Issue #147）
    assert.deepEqual(s.p.actions, [
      { type: "wait", issue: ISSUE, reason: "human", labelWritten: true, run: null, sha: "a1" },
      { type: "labels", issue: ISSUE, add: [], remove: [LABELS.inProgress] },
    ]);
    const failed = plan(
      s.ledger,
      { ...s.observed, pull: pull({ ci: FAIL(T0 + 2 * HOUR) }) },
      T0 + 3 * HOUR,
    );
    assert.equal(failed.phase, "human-wait");
    assert.deepEqual(failed.actions, []);
    // 実装中（回を取った後）なら、回を次の生存の知らせで降ろす
    const working = plan(
      ledger([run({ run: 1, job: "implement" })]),
      observed({ labels: [...GO, LABELS.help] }),
      T0 + 5 * MIN,
    );
    assert.equal(working.phase, "human-wait");
    assert.deepEqual(fires(working), []);
    assert.ok(types(working).includes("stop-run"));
  });
});

describe("場面の表 S（人待ちの出口）", () => {
  it("S1: Approve 待ち → Ready の失敗で人待ち → 人がラベルを外す → Approve 待ち。直しを起動しない", () => {
    const passed = pull({ ci: PASS(T0 + HOUR), review: PASS(T0 + HOUR) });
    const l = ledger(
      [implemented()],
      [waitRow({ reason: "ready-failed", since: T0 + 2 * HOUR, sha: "a1" })],
    );
    // ラベルが付いている間は人待ち（PR はまだ draft で、頭も同じなので、係は自分で解かない）
    const held = plan(l, observed({ labels: [...GO, LABELS.help], pull: passed }), T0 + 3 * HOUR);
    assert.equal(held.phase, "human-wait");
    assert.deepEqual(held.actions, []);
    const released = plan(l, observed({ labels: GO, pull: passed }), T0 + 3 * HOUR);
    assert.equal(released.phase, "approve-wait");
    assert.deepEqual(fires(released), []);
    assert.ok(types(released).includes("ready"));
    // 人が自分で Ready にした（draft が外れた）→ 原因が消えたので、ラベルを外さなくても解く
    const manual = plan(
      l,
      observed({ labels: [...GO, LABELS.help], pull: { ...passed, draft: false } }),
      T0 + 3 * HOUR,
    );
    assert.equal(manual.phase, "approve-wait");
  });

  it("S2: 最初の実装の PR が開いている人待ち → 人がラベルを外す → PR の事実で決める（実装を起動しない）", () => {
    const blocked = run({ run: 1, job: "implement", end: "blocked", endedAt: T0 + HOUR });
    const l = ledger([blocked], [waitRow({ reason: "answer", since: T0 + HOUR, run: 1 })]);
    const p = plan(l, observed({ labels: GO, pull: pull() }), T0 + 2 * HOUR);
    assert.equal(p.phase, "review-wait");
    assert.deepEqual(fires(p), []);
  });

  it("S5: 人待ちの間に頭の commit が替わった（前の commit では通っていた）→ 新しい頭で決める", () => {
    const l = ledger(
      [implemented()],
      [waitRow({ reason: "human", since: T0 + 2 * HOUR, sha: "a1" })],
    );
    const p = plan(l, observed({ labels: GO, pull: pull({ headSha: "b2" }) }), T0 + 3 * HOUR);
    assert.equal(p.phase, "review-wait");
    assert.deepEqual(firstOf(p, "ready"), undefined);
    assert.deepEqual(firstOf(p, "see-head"), { type: "see-head", issue: ISSUE, pr: 20, sha: "b2" });
    // Ready の失敗で人待ち → 頭が替わった → 原因が消えたので、ラベルを外さなくても解く（レビュー待ち）
    const rf = ledger(
      [implemented()],
      [waitRow({ reason: "ready-failed", since: T0 + 2 * HOUR, sha: "a1" })],
    );
    const q = plan(
      rf,
      observed({ labels: [...GO, LABELS.help], pull: pull({ headSha: "b2" }) }),
      T0 + 3 * HOUR,
    );
    assert.equal(q.phase, "review-wait");
  });
});

describe("場面の表 P（出来事の順・遅れ・落ち）", () => {
  const l = ledger([implemented()]);
  const base = observed({ labels: WORKING, status: { name: "In review", category: "started" } });

  it("P1: CI の成功が、後から付いたラベルの出来事より遅れて届く → 順に関わらず、今の姿で Approve 待ち", () => {
    const final = {
      ...base,
      labels: [...base.labels, "docs"],
      pull: pull({ ci: PASS(T0 + HOUR), review: PASS(T0 + 50 * MIN) }),
    };
    const onLabel = plan(l, final, T0 + HOUR + MIN);
    const onCi = plan(l, final, T0 + HOUR + 2 * MIN);
    assert.equal(onLabel.phase, "approve-wait");
    assert.equal(onCi.phase, "approve-wait");
    assert.deepEqual(onLabel.actions, onCi.actions);
  });

  it("P2: PR の古い出来事が遅れて届く → 今の姿は変わらないので、何もしない", () => {
    const s = step(
      l,
      { ...base, pull: pull({ ci: PASS(T0 + HOUR), review: PASS(T0 + HOUR) }) },
      T0 + 2 * HOUR,
    );
    assert.equal(s.p.phase, "approve-wait");
    const late = plan(s.ledger, s.observed, T0 + 3 * HOUR);
    assert.equal(late.phase, "approve-wait");
    assert.deepEqual(late.actions, []);
  });

  it("P3: Webhook が 1 つ落ちた（ラベルを外した・チェックが通った・マージされた）→ 次の見直しで拾う", () => {
    const waiting = ledger([implemented()], [waitRow({ reason: "answer", since: T0 + HOUR })]);
    assert.equal(plan(waiting, { ...base, pull: pull() }, T0 + 2 * HOUR).phase, "review-wait");
    assert.equal(
      plan(
        l,
        { ...base, pull: pull({ ci: PASS(T0 + HOUR), review: PASS(T0 + HOUR) }) },
        T0 + 2 * HOUR,
      ).phase,
      "approve-wait",
    );
    const merged = pull({ state: "merged", draft: false, closedAt: T0 + 2 * HOUR });
    // 係の PR がマージされ、Issue が開いたまま: 人待ち pr-merged で知らせる（Issue #310）
    const open = plan(l, { ...base, pull: merged }, T0 + 5 * HOUR);
    assert.equal(open.phase, "human-wait");
    assert.equal(open.wait, "pr-merged");
    assert.deepEqual(fires(open), []);
    assert.equal(plan(l, { ...base, open: false, pull: merged }, T0 + 5 * HOUR).phase, "done");
  });
});

describe("場面の表 B・E", () => {
  it("B3: 係の回が無いのに、Issue のブランチに PR が開いた（人のセッション）→ 人が進めている。起動しない", () => {
    const o = observed({ labels: GO, pull: pull({ ci: FAIL(T0 + HOUR) }) });
    const p = plan(ledger(), o, T0 + 2 * HOUR);
    assert.equal(p.phase, "human-driven");
    assert.deepEqual(fires(p), []);
    assert.ok(!types(p).includes("labels"));
  });

  it("E1: 起動して 15 分取らない → 1 回めは出し直し、2 回めは人待ち（期限切れ）", () => {
    const l = ledger([run({ run: 1, job: "implement", claimedAt: null })]);
    const o = observed({ labels: GO });
    const first = step(l, o, T0 + START_DEADLINE_MS + MIN);
    assert.equal(first.p.phase, "implementing");
    assert.deepEqual(first.p.actions.slice(0, 2), [
      { type: "end-run", issue: ISSUE, run: 1, end: "expired", at: T0 + START_DEADLINE_MS },
      { type: "fire", issue: ISSUE, run: 2, job: "implement", pr: null, sha: null },
    ]);
    const second = step(first.ledger, first.observed, T0 + 2 * START_DEADLINE_MS + 2 * MIN);
    assert.equal(second.p.phase, "human-wait");
    assert.equal(second.p.wait, "expired");
    assert.deepEqual(fires(second.p), []);
    assert.deepEqual(firstOf(second.p, "labels")?.add, [LABELS.help]);
  });

  it("E1: 取って 20 分生存が無い → 1 回めは出し直し、2 回めは人待ち", () => {
    const claimed = run({
      run: 2,
      job: "fix",
      pr: 20,
      sha: "a1",
      claimedAt: T0 + MIN,
      aliveAt: T0 + 5 * MIN,
    });
    const o = observed({ labels: WORKING, pull: pull({ ci: FAIL(T0) }) });
    const l = ledger([implemented(T0 - HOUR), claimed]);
    const alive = plan(l, o, T0 + 5 * MIN + AI_DEADLINE_MS - MIN);
    assert.equal(alive.phase, "fixing");
    assert.equal(alive.nextAt, T0 + 5 * MIN + AI_DEADLINE_MS);
    const first = step(l, o, T0 + 5 * MIN + AI_DEADLINE_MS);
    assert.equal(first.p.phase, "fixing");
    assert.deepEqual(fires(first.p), [
      { type: "fire", issue: ISSUE, run: 3, job: "fix", pr: 20, sha: "a1" },
    ]);
    const later = first.ledger.runs.map((r) => (r.run === 3 ? { ...r, claimedAt: T0 + HOUR } : r));
    const second = plan(
      { ...first.ledger, runs: later },
      first.observed,
      T0 + HOUR + AI_DEADLINE_MS,
    );
    assert.equal(second.phase, "human-wait");
    assert.equal(second.wait, "expired");
  });

  it("E1: 起動が 60 分通らない（上限で待った）→ 起動の失敗で人待ち", () => {
    const l = ledger([run({ run: 1, job: "implement", firedAt: null, claimedAt: null })]);
    const p = plan(l, observed({ labels: GO }), T0 + MAX_FIRE_WAIT_MS);
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "fire-failed");
  });

  it("E2: 今の頭で 4 時間動かない → レビューを起こし直す（今の rereview と同じ）。2 回めは人待ち", () => {
    const seen = T0 + 30 * MIN;
    const o = observed({ labels: WORKING, pull: pull() });
    const before = plan(ledger([implemented()]), o, seen + OUTSIDE_DEADLINE_MS - MIN);
    assert.equal(before.phase, "review-wait");
    assert.equal(before.nextAt, seen + OUTSIDE_DEADLINE_MS);
    const first = step(ledger([implemented()]), o, seen + OUTSIDE_DEADLINE_MS);
    assert.deepEqual(fires(first.p), [
      { type: "fire", issue: ISSUE, run: 2, job: "rereview", pr: 20, sha: "a1" },
    ]);
    const second = plan(first.ledger, first.observed, seen + 2 * OUTSIDE_DEADLINE_MS);
    assert.equal(second.phase, "human-wait");
    assert.equal(second.wait, "expired");
    // Pullfrog の合否はもう通っている（待っているのは CI）→ 起こし直しは無駄なので、すぐ人待ち
    const reviewed = plan(
      ledger([implemented()]),
      { ...o, pull: pull({ review: PASS(seen) }) },
      seen + OUTSIDE_DEADLINE_MS,
    );
    assert.equal(reviewed.phase, "human-wait");
  });
});

describe("場面の表 T（Issue のステータス）", () => {
  it("T1: 人が画面で担当者を付けて、GitHub がステータスを Todo に動かした（合図のラベルは無い）→ 起動しない。ステータスを戻す", () => {
    const todo = { name: "Todo", category: "planned" as const };
    // 係が持っていない Issue: 人が進めているので、ステータスも書かない
    const fresh = plan(ledger(), observed({ assignees: ["someone"], status: todo }), T0);
    assert.equal(fresh.phase, "human-driven");
    assert.deepEqual(fresh.actions, []);
    // リファインメントの待ち: 起動はリファインメントだけ（実装しない）。ステータスは Backlog に戻す
    const refine = plan(
      ledger(),
      observed({ labels: [LABELS.refine], assignees: ["someone"], status: todo }),
      T0,
      {
        room: false,
      },
    );
    assert.equal(refine.phase, "refine-wait");
    assert.deepEqual(firstOf(refine, "status"), {
      type: "status",
      issue: ISSUE,
      name: "Backlog",
      category: "backlog",
    });
    // 実装中: In progress に戻す
    const working = plan(
      ledger([run({ run: 1, job: "implement" })]),
      observed({ labels: WORKING, status: todo }),
      T0 + 2 * MIN,
    );
    assert.equal(working.phase, "implementing");
    assert.deepEqual(working.actions, [
      { type: "status", issue: ISSUE, name: "In progress", category: "started" },
    ]);
  });

  it("T2: 係がステータスを書いた後に、その status_changed が届く → 今の姿は変わらないので、何もしない", () => {
    const working = ledger([run({ run: 1, job: "implement" })]);
    const s = step(
      working,
      observed({ labels: WORKING, status: { name: "Todo", category: "planned" } }),
      T0 + 2 * MIN,
    );
    const echo = plan(working, s.observed, T0 + 3 * MIN);
    assert.equal(echo.phase, "implementing");
    assert.deepEqual(echo.actions, []);
  });

  it("ステータスは分類と名前で比べる（In progress と In review は同じ started でも、名前が違えば戻す）", () => {
    const o = observed({
      labels: WORKING,
      status: { name: "In progress", category: "started" },
      pull: pull(),
    });
    const review = plan(ledger([implemented()]), o, T0 + HOUR);
    assert.equal(review.phase, "review-wait");
    assert.deepEqual(review.actions, [
      { type: "status", issue: ISSUE, name: "In review", category: "started" },
    ]);
    const working = plan(
      ledger([run({ run: 1, job: "implement" })]),
      observed({ labels: WORKING, status: { name: "In review", category: "started" } }),
      T0 + 2 * MIN,
    );
    assert.deepEqual(working.actions, [
      { type: "status", issue: ISSUE, name: "In progress", category: "started" },
    ]);
  });
});

describe("止める指摘の場面（レビューで見つかったもの）", () => {
  it("指摘 1: リファインメントが問いで止まった後に人が答えた → リファインメントの待ちに戻る（実装しない・status:ready を付けない）", () => {
    const blocked = run({ run: 1, job: "refine", end: "blocked", endedAt: T0 + HOUR });
    const l = ledger([blocked], [waitRow({ reason: "answer", since: T0 + HOUR, run: 1 })]);
    const p = plan(l, observed({ labels: [LABELS.auto] }), T0 + 2 * HOUR);
    assert.equal(p.phase, "refine-wait");
    assert.deepEqual(
      fires(p).map((a) => a.job),
      ["refine"],
    );
    assert.ok(!p.actions.some((a) => a.type === "labels" && a.add.includes(LABELS.ready)));
  });

  it("指摘 2: マージしていない PR の Issue を閉じて開き直した → 合図が無いので起動しない", () => {
    const closedPull = pull({ state: "closed", closedAt: T0 + 2 * HOUR });
    const closing = step(
      ledger([implemented()]),
      observed({ open: false, labels: WORKING, pull: closedPull }),
      T0 + 3 * HOUR,
    );
    const reopened = plan(
      closing.ledger,
      { ...closing.observed, open: true, labels: [LABELS.auto] },
      T0 + 4 * HOUR,
    );
    assert.equal(reopened.phase, "human-driven");
    assert.deepEqual(fires(reopened), []);
  });

  it("開き直した後の新しい回が問いで止まって人が答えた → 前のまとまりの閉じた・マージ済みの PR を読まず、実装の待ちに戻る", () => {
    for (const old of [
      pull({ state: "closed", closedAt: T0 + 2 * HOUR }),
      pull({ state: "merged", draft: false, closedAt: T0 + 2 * HOUR }),
    ]) {
      const closing = step(
        ledger([implemented()]),
        observed({ open: false, labels: WORKING, pull: old }),
        T0 + 3 * HOUR,
      );
      const reopened = { ...closing.observed, open: true, labels: GO };
      const started = step(closing.ledger, reopened, T0 + 4 * HOUR);
      assert.deepEqual(
        fires(started.p).map((a) => a.job),
        ["implement"],
        old.state,
      );
      const blocked = {
        ...started.ledger,
        runs: started.ledger.runs.map((r) =>
          r.run === 2
            ? {
                ...r,
                claimedAt: T0 + 4 * HOUR + MIN,
                end: "blocked" as const,
                endedAt: T0 + 5 * HOUR,
              }
            : r,
        ),
      };
      const asked = step(blocked, started.observed, T0 + 5 * HOUR + MIN);
      assert.equal(asked.p.wait, "answer", old.state);
      const answered = plan(asked.ledger, { ...asked.observed, labels: GO }, T0 + 6 * HOUR);
      assert.equal(answered.phase, "implement-wait", old.state);
      assert.deepEqual(
        fires(answered).map((a) => a.job),
        ["implement"],
        old.state,
      );
    }
  });

  it("係が一度も見ないうちに閉じた PR（開いた出来事が落ちた）→ この回が作った PR として、PR が閉じた人待ちにする", () => {
    const l = ledger([implemented()], [], { heads: [] });
    const p = plan(
      l,
      observed({ labels: WORKING, pull: pull({ state: "closed", closedAt: T0 + HOUR }) }),
      T0 + 2 * HOUR,
    );
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "pr-closed");
  });

  it("新しい回が PR を作ったが、まだ見えない（見えるのは前の閉じた PR）→ レビュー待ちのまま。実装を 2 度頼まない", () => {
    const newRun = (at: number) =>
      run({ run: 2, job: "implement", requestedAt: at, end: "pr-created", endedAt: at + 30 * MIN });
    const old = pull({ state: "closed", closedAt: T0 + 2 * HOUR });
    // 開き直す前のまとまりの PR（頭を見たのは、まとまりの終わりより前）
    const reopened = ledger([implemented(), newRun(T0 + 4 * HOUR)], [], {
      closedAt: T0 + 3 * HOUR,
    });
    const a = plan(reopened, observed({ labels: GO, pull: old }), T0 + 5 * HOUR);
    assert.equal(a.phase, "review-wait");
    assert.deepEqual(fires(a), []);
    // 同じまとまりの中で、前の PR が閉じた人待ちを人が解き、新しい回が PR を作った
    const released = ledger(
      [implemented(), newRun(T0 + 4 * HOUR)],
      [
        waitRow({
          reason: "pr-closed",
          since: T0 + 3 * HOUR,
          sha: "a1",
          releasedAt: T0 + 3 * HOUR + 30 * MIN,
        }),
      ],
    );
    const b = plan(released, observed({ labels: GO, pull: old }), T0 + 5 * HOUR);
    assert.equal(b.phase, "review-wait");
    assert.deepEqual(fires(b), []);
  });

  it("指摘 3: 係の時計が GitHub より遅れていても、Ready の失敗の人待ちは解けない（時刻を比べない）", () => {
    // 人待ちに入った時刻（係の時計）より、チェックの完了（GitHub の時刻）が 3 秒後に見える
    const since = T0 + HOUR;
    const l = ledger([implemented()], [waitRow({ reason: "ready-failed", since, sha: "a1" })]);
    const o = observed({
      labels: [...GO, LABELS.help],
      pull: pull({ ci: PASS(since + 3000), review: PASS(since + 3000) }),
    });
    const p = plan(l, o, since + MIN);
    assert.equal(p.phase, "human-wait");
    assert.deepEqual(p.actions, []);
  });

  it("指摘 3: 同じ頭の commit に、直しを 2 度頼まない（回の行の頭で見分ける）。新しい頭で落ちたら頼む", () => {
    const fixed = run({
      run: 2,
      job: "fix",
      pr: 20,
      sha: "a1",
      end: "fixed",
      endedAt: T0 + 2 * HOUR,
    });
    const l = ledger([implemented(), fixed]);
    const same = plan(
      l,
      observed({ labels: WORKING, pull: pull({ ci: FAIL(T0 + 3 * HOUR) }) }),
      T0 + 3 * HOUR,
    );
    assert.equal(same.phase, "review-wait");
    assert.deepEqual(fires(same), []);
    const next = plan(
      l,
      observed({ labels: WORKING, pull: pull({ headSha: "b2", ci: FAIL(T0) }) }),
      T0 + 3 * HOUR,
    );
    assert.equal(next.phase, "fix-wait");
    assert.deepEqual(
      fires(next).map((a) => [a.job, a.sha]),
      [["fix", "b2"]],
    );
  });

  it("指摘 4: 長く Approve 待ちだった PR に人が commit を足した → すぐに起こし直さず、新しい頭で 4 時間待つ", () => {
    const now = T0 + 20 * HOUR;
    const p = plan(
      ledger([implemented()]),
      observed({ labels: WORKING, pull: pull({ headSha: "b2" }) }),
      now,
    );
    assert.equal(p.phase, "review-wait");
    assert.deepEqual(fires(p), []);
    assert.equal(p.nextAt, now + OUTSIDE_DEADLINE_MS);
    assert.deepEqual(firstOf(p, "see-head"), { type: "see-head", issue: ISSUE, pr: 20, sha: "b2" });
  });

  it("期限切れで出し直した直しの回は、直しの回数に入れない", () => {
    const fixes = [
      run({ run: 2, job: "fix", pr: 20, sha: "f2", end: "fixed", endedAt: T0 + 2 * HOUR }),
      run({ run: 3, job: "fix", pr: 20, sha: "f3", end: "expired", endedAt: T0 + 3 * HOUR }),
      run({ run: 4, job: "fix", pr: 20, sha: "f3", end: "fixed", endedAt: T0 + 4 * HOUR }),
    ];
    const p = plan(
      ledger([implemented(), ...fixes]),
      observed({ labels: WORKING, pull: pull({ headSha: "f5", ci: FAIL(T0) }) }),
      T0 + 5 * HOUR,
    );
    assert.equal(p.phase, "fix-wait");
  });
});

describe("親のレビューの止める指摘・止めない指摘（cebd40f の後）", () => {
  for (const [name, stopLabels] of [
    ["needs:help", [LABELS.help]],
    ["implement:interactive", [LABELS.interactive]],
  ] as const) {
    it(`止める 1: 動いている回を人が止めた（${name}）→ 「止めた」で終える。期限切れに数えず、人が解いたら合図と関門で決める`, () => {
      // 前に期限切れの回が 1 つある
      const earlier = run({
        run: 1,
        job: "implement",
        claimedAt: null,
        end: "expired",
        endedAt: T0,
      });
      const working = run({
        run: 2,
        job: "implement",
        requestedAt: T0 + MIN,
        claimedAt: T0 + 2 * MIN,
      });
      const stopping = step(
        ledger([earlier, working]),
        observed({ labels: [...WORKING, ...stopLabels] }),
        T0 + 5 * MIN,
      );
      assert.deepEqual(stopping.p.actions.slice(-3), [
        { type: "end-run", issue: ISSUE, run: 2, end: "stopped", at: T0 + 5 * MIN },
        { type: "stop-run", issue: ISSUE, run: 2 },
        { type: "labels", issue: ISSUE, add: [], remove: [LABELS.inProgress] },
      ]);
      // 40 分後: 期限切れで終えない
      const later = step(stopping.ledger, stopping.observed, T0 + 45 * MIN);
      assert.ok(!types(later.p).includes("end-run"));
      // 60 分後に人が外した: 出し直し（関門を通らない）も、期限切れの人待ちも出さず、関門を通る実装の待ち
      const released = plan(later.ledger, { ...later.observed, labels: WORKING }, T0 + 65 * MIN, {
        room: false,
      });
      assert.equal(released.phase, "implement-wait", name);
      assert.equal(released.job, "implement");
      assert.deepEqual(fires(released), []);
      assert.ok(!released.actions.some((a) => a.type === "wait"), name);
      assert.ok(
        !released.actions.some((a) => a.type === "labels" && a.add.includes(LABELS.help)),
        name,
      );
    });
  }

  it("動いている直しの回を人が止め、push せずに解いた → 同じ頭でも、関門を通る直しの待ちに戻る（止めた直しは数えない）", () => {
    const fixing = run({
      run: 2,
      job: "fix",
      pr: 20,
      sha: "a1",
      requestedAt: T0 + HOUR,
      claimedAt: T0 + HOUR + MIN,
    });
    const o = observed({
      labels: [...WORKING, LABELS.help],
      pull: pull({ ci: FAIL(T0 + 50 * MIN) }),
    });
    const stopping = step(ledger([implemented(), fixing]), o, T0 + HOUR + 5 * MIN);
    assert.ok(types(stopping.p).includes("stop-run"));
    const released = plan(
      stopping.ledger,
      { ...stopping.observed, labels: WORKING },
      T0 + 2 * HOUR,
      { room: false },
    );
    assert.equal(released.phase, "fix-wait");
    assert.equal(released.job, "fix");
  });

  it("止める 2: PR を作ったと終えたのに PR が見えない → 外の番の期限までレビュー待ち、過ぎたら人待ち（PR が見えない）", () => {
    const made = run({ run: 1, job: "implement", end: "pr-created", endedAt: T0 + 30 * MIN });
    const l = ledger([made], [], { heads: [] });
    const wait = plan(l, observed({ labels: WORKING }), T0 + HOUR);
    assert.equal(wait.phase, "review-wait");
    assert.equal(wait.nextAt, T0 + 30 * MIN + OUTSIDE_DEADLINE_MS);
    const late = plan(l, observed({ labels: WORKING }), T0 + 30 * MIN + OUTSIDE_DEADLINE_MS);
    assert.equal(late.phase, "human-wait");
    assert.equal(late.wait, "pr-missing");
    // 見えたら、その PR を回に結ぶ
    const seen = plan(l, observed({ labels: WORKING, pull: pull() }), T0 + HOUR);
    assert.equal(seen.phase, "review-wait");
    assert.deepEqual(firstOf(seen, "bind-pr"), { type: "bind-pr", issue: ISSUE, run: 1, pr: 20 });
  });

  it("止める 2: 開き直した後の回が、前の PR を同じ頭のまま開き直した → 前のまとまりの頭の行を読まず、4 時間を数え直す", () => {
    const l = ledger(
      [
        implemented(),
        run({
          run: 2,
          job: "implement",
          requestedAt: T0 + 10 * HOUR,
          end: "pr-created",
          endedAt: T0 + 10 * HOUR + MIN,
          madePr: 20,
        }),
      ],
      [],
      { closedAt: T0 + 5 * HOUR },
    );
    const now = T0 + 10 * HOUR + 10 * MIN;
    const p = plan(l, observed({ labels: WORKING, pull: pull() }), now);
    assert.equal(p.phase, "review-wait");
    assert.deepEqual(fires(p), []);
    assert.equal(p.nextAt, now + OUTSIDE_DEADLINE_MS);
    assert.deepEqual(firstOf(p, "see-head"), { type: "see-head", issue: ISSUE, pr: 20, sha: "a1" });
  });

  it("解いた人待ちのラベルを係が外し終えるまでは、残ったラベルを「人が止めた」と読まない", () => {
    const released = waitRow({
      reason: "check-halted",
      since: T0 + HOUR,
      sha: "a1",
      releasedAt: T0 + 2 * HOUR,
    });
    const l = ledger([implemented()], [{ ...released, labelClearedAt: null }]);
    const o = observed({
      labels: [...WORKING, LABELS.help],
      pull: pull({ ci: PASS(T0), review: PASS(T0) }),
    });
    const p = plan(l, o, T0 + 2 * HOUR + MIN);
    assert.equal(p.phase, "approve-wait");
    assert.ok(!types(p).includes("wait"));
    // 外し終えた後に残っていれば、人が付け直したものとして読む
    const cleared = plan(ledger([implemented()], [released]), o, T0 + 2 * HOUR + MIN);
    assert.equal(cleared.phase, "human-wait");
    assert.equal(cleared.wait, "human");
  });

  it("起こし直しの回が問いで止まった・失敗した → ほかの仕事と同じに人待ち", () => {
    for (const [end, reason] of [
      ["blocked", "answer"],
      ["failed", "routine-failed"],
    ] as const) {
      const rereview = run({
        run: 2,
        job: "rereview",
        pr: 20,
        sha: "a1",
        end,
        endedAt: T0 + 5 * HOUR,
      });
      const p = plan(
        ledger([implemented(), rereview]),
        observed({ labels: WORKING, pull: pull() }),
        T0 + 6 * HOUR,
      );
      assert.equal(p.phase, "human-wait", end);
      assert.equal(p.wait, reason, end);
    }
  });

  it("動いている回のまま Issue が閉じた → 回を降ろす", () => {
    const p = plan(
      ledger([run({ run: 1, job: "implement" })]),
      observed({ open: false, labels: WORKING }),
      T0 + 5 * MIN,
    );
    assert.equal(p.phase, "done");
    assert.ok(types(p).includes("stop-run"));
  });

  it("人が needs:* を外したが status:ready が無い → 人待ちのまま、足りないもの（status:ready）を 1 回知らせる", () => {
    const blocked = run({ run: 1, job: "implement", end: "blocked", endedAt: T0 + HOUR });
    const l = ledger([blocked], [waitRow({ reason: "answer", since: T0 + HOUR, run: 1 })]);
    const s = step(l, observed({ labels: [LABELS.auto] }), T0 + 2 * HOUR);
    assert.equal(s.p.phase, "human-wait");
    assert.deepEqual(firstOf(s.p, "tell")?.missing, ["status:ready"]);
    assert.deepEqual(plan(s.ledger, s.observed, T0 + 2 * HOUR + 3 * MIN).actions, []);
    const back = plan(s.ledger, { ...s.observed, labels: GO }, T0 + 2 * HOUR + 3 * MIN);
    assert.equal(back.phase, "implement-wait");
  });
});

describe("流れ（台帳と今の姿を順に進める）", () => {
  it("合図 → 実装 → PR → 落ちた → 直し → 通った → Approve 待ち → マージ → 終わり", () => {
    let l = ledger([], [], { heads: [] });
    let o = observed({ labels: GO, status: { name: "Backlog", category: "backlog" } });
    const phases: string[] = [];
    const go = (now: number, change: (o: Observed) => Observed = (x) => x) => {
      const s = step(l, change(o), now);
      phases.push(s.p.phase);
      l = s.ledger;
      o = s.observed;
      return s.p;
    };
    go(T0); // 実装の待ち → 起動
    l = { ...l, runs: l.runs.map((r) => ({ ...r, claimedAt: T0 + MIN })) };
    go(T0 + 2 * MIN); // 実装中
    go(T0 + 20 * MIN, (x) => ({ ...x, pull: pull() })); // PR が開いた → レビュー待ち
    l = { ...l, runs: l.runs.map((r) => ({ ...r, end: "pr-created", endedAt: T0 + 21 * MIN })) };
    const failed = go(T0 + HOUR, (x) => ({ ...x, pull: pull({ ci: FAIL(T0 + 50 * MIN) }) })); // 落ちた → 直しの待ち → 起動
    assert.deepEqual(
      fires(failed).map((a) => a.job),
      ["fix"],
    );
    // 直しの回が終わったが、まだ頭が替わっていない: 同じ失敗に 2 度目の直しを頼まない
    l = {
      ...l,
      runs: l.runs.map((r) =>
        r.job === "fix"
          ? { ...r, claimedAt: T0 + HOUR + MIN, end: "fixed", endedAt: T0 + HOUR + 10 * MIN }
          : r,
      ),
    };
    const same = go(T0 + HOUR + 11 * MIN);
    assert.deepEqual(fires(same), []);
    go(T0 + 2 * HOUR, (x) => ({
      ...x,
      pull: pull({ headSha: "b2", ci: PASS(T0), review: PASS(T0) }),
    }));
    go(T0 + 3 * HOUR, (x) => ({ ...x, open: false, pull: { ...x.pull!, state: "merged" } }));
    assert.deepEqual(phases, [
      "implement-wait",
      "implementing",
      "review-wait",
      "fix-wait",
      "review-wait",
      "approve-wait",
      "done",
    ]);
    // status:ready は Issue の状態（整った）なので、着手では外さない。閉じたときに、implement:auto と一緒に外す（Issue #155）
    assert.deepEqual(o.labels, []);
  });

  it("リファインメント: refine を受け取ったら外す。refined の後は、人が合図を付けるまで待つ（足りないものを知らせる）", () => {
    const refining = plan(
      ledger([run({ run: 1, job: "refine" })]),
      observed({ labels: [LABELS.refine] }),
      T0 + 2 * MIN,
    );
    assert.equal(refining.phase, "refining");
    assert.deepEqual(firstOf(refining, "labels"), {
      type: "labels",
      issue: ISSUE,
      add: [LABELS.inProgress],
      remove: [LABELS.refine],
    });
    const refined = run({ run: 1, job: "refine", end: "refined", endedAt: T0 + 10 * MIN });
    const p = plan(
      ledger([refined]),
      observed({ labels: [LABELS.auto, LABELS.inProgress] }),
      T0 + 11 * MIN,
    );
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "missing");
    assert.deepEqual(firstOf(p, "tell")?.missing, ["status:ready"]);
    const go = plan(ledger([refined]), observed({ labels: GO }), T0 + 11 * MIN, { room: false });
    assert.equal(go.phase, "implement-wait");
    const interactive = plan(
      ledger([{ ...refined, end: "refined-interactive" }]),
      observed({ labels: [LABELS.inProgress] }),
      T0 + 11 * MIN,
    );
    assert.equal(interactive.phase, "human-driven");
  });

  it("同じ台帳と今の姿には、いつも同じ答えを返す（時計を読まない）", () => {
    const l = ledger([implemented()]);
    const o = observed({ labels: GO, pull: pull({ ci: FAIL(T0 + HOUR) }) });
    assert.deepEqual(plan(l, o, T0 + 2 * HOUR), plan(l, o, T0 + 2 * HOUR));
  });
});
