/**
 * 「今の姿を読んで決める」形の場面の表（Issue #133）。どの場面も、台帳と今の姿を作って plan を呼び、状態の名前とすることを確かめる。
 * 時間の進む場面は、plan のすること（台帳と GitHub への書き込み）を当てた後の姿で、plan を順に呼ぶ。
 * plan には場面ごとの枝を足していない（src/core/plan.ts の先頭の「決め方」だけで通す）。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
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
    requestedAt: T0,
    firedAt: T0,
    claimedAt: T0 + MIN,
    aliveAt: null,
    end: null,
    endedAt: null,
    ...o,
  };
}

function waitRow(o: Partial<WaitRow> & Pick<WaitRow, "reason" | "since">): WaitRow {
  return { labelWrittenAt: o.since + MIN, releasedAt: null, ...o };
}

const ledger = (runs: RunRow[] = [], waits: WaitRow[] = []): Ledger => ({
  issue: ISSUE,
  runs,
  waits,
});

/** 実装の回が PR を作って終えた台帳（係の PR） */
const implemented = (at = T0): RunRow =>
  run({ run: 1, job: "implement", end: "pr-created", endedAt: at + 30 * MIN });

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
  for (const a of p.actions) {
    if (a.type === "fire") {
      runs.push(
        run({ run: a.run, job: a.job, pr: a.pr, requestedAt: now, firedAt: now, claimedAt: null }),
      );
    }
    if (a.type === "end-run") {
      runs = runs.map((r) => (r.run === a.run ? { ...r, end: a.end, endedAt: a.at } : r));
    }
    if (a.type === "wait")
      waits.push({ reason: a.reason, since: now, labelWrittenAt: now, releasedAt: null });
    if (a.type === "unwait")
      waits = waits.map((w) => (w.releasedAt === null ? { ...w, releasedAt: now } : w));
  }
  return { ...l, runs, waits };
}

/** 1 回見直して、すべて書いた後の台帳と姿 */
function step(l: Ledger, o: Observed, now: number) {
  const p = plan(l, o, now);
  return { p, ledger: afterLedger(l, p, now), observed: afterWrites(o, p) };
}

describe("場面の表 R（今の決まりでは戻れない・戻り先を誤る）", () => {
  it("R1: チェックの取り消しで人待ち → 人が流し直して両方が通った → Approve 待ち。needs:help を外し、Ready を頼む", () => {
    const l = ledger([implemented()], [waitRow({ reason: "check-halted", since: T0 + HOUR })]);
    const o = observed({
      labels: [LABELS.auto, LABELS.help],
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

  it("R1: 取り消しのまま → 人待ちのまま。流し直して、まだ結果が出ていない → レビュー待ち（原因が消えた）", () => {
    const l = ledger([implemented()], [waitRow({ reason: "check-halted", since: T0 + HOUR })]);
    const halted = observed({
      labels: [LABELS.auto, LABELS.help],
      pull: pull({ ci: check("cancelled", T0 + HOUR), review: PASS(T0 + HOUR) }),
    });
    const still = plan(l, halted, T0 + 2 * HOUR);
    assert.equal(still.phase, "human-wait");
    assert.equal(still.wait, "check-halted");
    assert.deepEqual(still.actions, []);
    const rerun = plan(l, { ...halted, pull: pull({ review: PASS(T0 + HOUR) }) }, T0 + 2 * HOUR);
    assert.equal(rerun.phase, "review-wait");
    assert.ok(types(rerun).includes("unwait"));
    assert.deepEqual(fires(rerun), []);
  });

  for (const [name, runs, reason] of [
    [
      "直しの上限",
      [
        implemented(),
        ...[2, 3, 4].map((n) =>
          run({ run: n, job: "fix", pr: 20, end: "fixed", endedAt: T0 + n * HOUR }),
        ),
      ],
      "fix-limit",
    ],
    [
      "起動の失敗",
      [
        implemented(),
        run({ run: 2, job: "fix", pr: 20, end: "fire-failed", endedAt: T0 + 2 * HOUR }),
      ],
      "fire-failed",
    ],
    [
      "Routine の失敗",
      [implemented(), run({ run: 2, job: "fix", pr: 20, end: "failed", endedAt: T0 + 2 * HOUR })],
      "routine-failed",
    ],
  ] as const) {
    it(`R2: ${name}で人待ち → 人が手で直して両方が通った → Approve 待ち`, () => {
      const l = ledger([...runs], [waitRow({ reason, since: T0 + 5 * HOUR })]);
      const o = observed({
        labels: [LABELS.auto, LABELS.help],
        pull: pull({ headSha: "b2", ci: PASS(T0 + 6 * HOUR), review: PASS(T0 + 6 * HOUR) }),
      });
      const p = plan(l, o, T0 + 7 * HOUR);
      assert.equal(p.phase, "approve-wait");
      assert.deepEqual(fires(p), []);
      assert.ok(types(p).includes("unwait"));
      assert.ok(types(p).includes("ready"));
    });
  }

  it("R2: 人待ちに入る前に、人が直して通っていた（台帳に人待ちが無い）→ 人待ちを出さずに Approve 待ち", () => {
    const l = ledger([
      implemented(),
      run({ run: 2, job: "fix", pr: 20, end: "failed", endedAt: T0 + 2 * HOUR }),
    ]);
    const o = observed({
      labels: [LABELS.auto, LABELS.inProgress],
      pull: pull({ ci: PASS(T0 + 3 * HOUR), review: PASS(T0 + 3 * HOUR) }),
    });
    const p = plan(l, o, T0 + 4 * HOUR);
    assert.equal(p.phase, "approve-wait");
    assert.ok(!types(p).includes("wait"));
  });

  it("R3: PR が通っているのに、人が needs:help を外した → Approve 待ち。起動しない", () => {
    for (const reason of ["human", "answer", "expired"] as const) {
      const l = ledger([implemented()], [waitRow({ reason, since: T0 + 3 * HOUR })]);
      const o = observed({
        labels: [LABELS.auto],
        pull: pull({ draft: false, ci: PASS(T0 + HOUR), review: PASS(T0 + HOUR) }),
      });
      const p = plan(l, o, T0 + 4 * HOUR);
      assert.equal(p.phase, "approve-wait", reason);
      assert.deepEqual(fires(p), [], reason);
      assert.ok(types(p).includes("unwait"), reason);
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
      const o = observed({ labels: [LABELS.auto, LABELS.inProgress], pull: pull(c) });
      const full = plan(l, o, T0 + 3 * HOUR, { room: false });
      assert.equal(full.phase, "fix-wait");
      assert.equal(full.job, "fix");
      assert.deepEqual(fires(full), []);
      const open = plan(l, o, T0 + 3 * HOUR, { room: true });
      assert.deepEqual(fires(open), [{ type: "fire", issue: ISSUE, run: 2, job: "fix", pr: 20 }]);
    }
  });

  it("R4: 関門は導いた状態で数える（人ごとの枠が埋まっていれば、直しを起動しない）", () => {
    const busy = [11, 12, 13].map((issue) => ({
      ledger: { issue, runs: [run({ run: 1, job: "implement" })], waits: [] },
      observed: observed({ issue, labels: [LABELS.auto, LABELS.inProgress] }),
    }));
    const failing = {
      ledger: ledger([implemented()]),
      observed: observed({
        labels: [LABELS.auto, LABELS.inProgress],
        pull: pull({ ci: FAIL(T0 + HOUR) }),
      }),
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
      ...busy[0],
      ledger: { ...busy[0].ledger, runs: [implemented()] },
      observed: {
        ...busy[0].observed,
        pull: pull({ number: 30, ci: PASS(now), review: PASS(now) }),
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
    const closedAt = T0 + 2 * HOUR;
    let l = ledger([implemented()]);
    let o = observed({
      labels: [LABELS.auto, LABELS.inProgress],
      pull: pull({ state: "closed", closedAt }),
    });
    const closed = step(l, o, closedAt + MIN);
    assert.equal(closed.p.phase, "human-wait");
    assert.equal(closed.p.wait, "pr-closed");
    assert.deepEqual(firstOf(closed.p, "labels")?.add, [LABELS.help]);
    l = closed.ledger;
    o = closed.observed;
    const reopened = plan(l, { ...o, pull: pull() }, closedAt + HOUR);
    assert.equal(reopened.phase, "review-wait");
    assert.deepEqual(fires(reopened), []);
    assert.ok(types(reopened).includes("unwait"));
    const passed = plan(
      l,
      { ...o, pull: pull({ ci: PASS(closedAt + HOUR), review: PASS(closedAt + HOUR) }) },
      closedAt + 2 * HOUR,
    );
    assert.equal(passed.phase, "approve-wait");
  });

  it("R6: 閉じた Issue → 終わり。開き直した → 終わりを出て、合図があれば待ち（マージ済みの PR だけを見て終わりに戻さない）", () => {
    const merged = pull({ state: "merged", draft: false, closedAt: T0 + 3 * HOUR });
    const l = ledger([implemented()]);
    const closed = plan(
      l,
      observed({
        open: false,
        closedAt: T0 + 3 * HOUR,
        labels: [LABELS.auto, LABELS.inProgress],
        pull: merged,
      }),
      T0 + 4 * HOUR,
    );
    assert.equal(closed.phase, "done");
    assert.deepEqual(firstOf(closed, "labels")?.remove, [LABELS.inProgress]);
    // マージ済みの PR がある: 合図が無ければ人が進めている（係は起動しない）。合図があれば実装の待ち
    const reopened = observed({ labels: [LABELS.auto], pull: merged });
    const idle = plan(l, reopened, T0 + 5 * HOUR);
    assert.equal(idle.phase, "human-driven");
    assert.deepEqual(fires(idle), []);
    const again = plan(l, { ...reopened, labels: [LABELS.auto, LABELS.ready] }, T0 + 5 * HOUR);
    assert.equal(again.phase, "implement-wait");
    assert.deepEqual(
      fires(again).map((a) => a.job),
      ["implement"],
    );
    // マージ済みの PR が無い（係の回も無い）: 合図があれば実装の待ち・無ければ人が進めている
    const plain = plan(ledger(), observed({ labels: [LABELS.ready, LABELS.auto] }), T0);
    assert.equal(plain.phase, "implement-wait");
    assert.equal(plan(ledger(), observed(), T0).phase, "human-driven");
  });

  it("R7: needs:* を外したが implement:auto が無い → 人待ちのまま。足りないものを出す（ラベルは付け直さない）", () => {
    const blocked = run({ run: 1, job: "implement", end: "blocked", endedAt: T0 + HOUR });
    const l = ledger([blocked], [waitRow({ reason: "answer", since: T0 + HOUR })]);
    const o = observed({ labels: [] });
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
    // 人が implement:auto を付けた → 実装の待ち（問いの答えを持って、実装からやり直す）
    const resumed = plan(s.ledger, { ...s.observed, labels: [LABELS.auto] }, T0 + 3 * HOUR);
    assert.equal(resumed.phase, "implement-wait");
    assert.deepEqual(
      fires(resumed).map((a) => a.job),
      ["implement"],
    );
  });

  it("R8: 実装中・レビュー待ちに implement:interactive → 人が進めている。失敗が来ても起動しない", () => {
    const working = ledger([run({ run: 1, job: "implement" })]);
    const p1 = plan(
      working,
      observed({ labels: [LABELS.auto, LABELS.interactive, LABELS.inProgress] }),
      T0 + 5 * MIN,
    );
    assert.equal(p1.phase, "human-driven");
    assert.deepEqual(p1.actions, []);
    const review = observed({
      labels: [LABELS.auto, LABELS.interactive, LABELS.inProgress],
      pull: pull({ ci: FAIL(T0 + HOUR) }),
    });
    const p2 = plan(ledger([implemented()]), review, T0 + 2 * HOUR);
    assert.equal(p2.phase, "human-driven");
    assert.deepEqual(fires(p2), []);
  });

  it("R8: 実装中・レビュー待ちに needs:help → 人待ち（人が止めた）。失敗が来ても起動しない", () => {
    const s = step(
      ledger([implemented()]),
      observed({ labels: [LABELS.auto, LABELS.help, LABELS.inProgress], pull: pull() }),
      T0 + HOUR,
    );
    assert.equal(s.p.phase, "human-wait");
    assert.equal(s.p.wait, "human");
    // 人が付けたものに触らない（status:in-progress も残す）
    assert.deepEqual(s.p.actions, [
      { type: "wait", issue: ISSUE, reason: "human", labelWritten: true },
    ]);
    const failed = plan(
      s.ledger,
      { ...s.observed, pull: pull({ ci: FAIL(T0 + 2 * HOUR) }) },
      T0 + 3 * HOUR,
    );
    assert.equal(failed.phase, "human-wait");
    assert.deepEqual(failed.actions, []);
    // 実装中（回を取った後）でも同じ。回は止めない（終わりを待つ）が、状態は人待ち
    const working = plan(
      ledger([run({ run: 1, job: "implement" })]),
      observed({ labels: [LABELS.auto, LABELS.help] }),
      T0 + 5 * MIN,
    );
    assert.equal(working.phase, "human-wait");
    assert.deepEqual(fires(working), []);
  });
});

describe("場面の表 S（人待ちの出口）", () => {
  it("S1: Approve 待ち → Ready の失敗で人待ち → 人がラベルを外す → Approve 待ち。直しを起動しない", () => {
    const passed = pull({ ci: PASS(T0 + HOUR), review: PASS(T0 + HOUR) });
    const l = ledger([implemented()], [waitRow({ reason: "ready-failed", since: T0 + 2 * HOUR })]);
    // ラベルが付いている間は人待ち（通ったのは人待ちに入る前なので、係は自分で解かない）
    const held = plan(
      l,
      observed({ labels: [LABELS.auto, LABELS.help], pull: passed }),
      T0 + 3 * HOUR,
    );
    assert.equal(held.phase, "human-wait");
    assert.deepEqual(held.actions, []);
    const released = plan(l, observed({ labels: [LABELS.auto], pull: passed }), T0 + 3 * HOUR);
    assert.equal(released.phase, "approve-wait");
    assert.deepEqual(fires(released), []);
    assert.ok(types(released).includes("ready"));
    // 人が自分で Ready にした（draft が外れた）→ 原因が消えたので、ラベルを外さなくても解く
    const manual = plan(
      l,
      observed({ labels: [LABELS.auto, LABELS.help], pull: { ...passed, draft: false } }),
      T0 + 3 * HOUR,
    );
    assert.equal(manual.phase, "approve-wait");
  });

  it("S2: 最初の実装の PR が開いている人待ち → 人がラベルを外す → PR の事実で決める（実装を起動しない）", () => {
    const blocked = run({ run: 1, job: "implement", end: "blocked", endedAt: T0 + HOUR });
    const l = ledger([blocked], [waitRow({ reason: "answer", since: T0 + HOUR })]);
    const p = plan(l, observed({ labels: [LABELS.auto], pull: pull() }), T0 + 2 * HOUR);
    assert.equal(p.phase, "review-wait");
    assert.deepEqual(fires(p), []);
  });

  it("S5: 人待ちの間に頭の commit が替わった（前の commit では通っていた）→ 新しい頭で決める", () => {
    const l = ledger([implemented()], [waitRow({ reason: "human", since: T0 + 2 * HOUR })]);
    const p = plan(
      l,
      observed({ labels: [LABELS.auto], pull: pull({ headSha: "b2" }) }),
      T0 + 3 * HOUR,
    );
    assert.equal(p.phase, "review-wait");
    assert.deepEqual(firstOf(p, "ready"), undefined);
    // Ready の失敗で人待ち → 頭が替わってまだ → 原因が消えたので、ラベルを外さなくても解く（レビュー待ち）
    const rf = ledger([implemented()], [waitRow({ reason: "ready-failed", since: T0 + 2 * HOUR })]);
    const q = plan(
      rf,
      observed({ labels: [LABELS.auto, LABELS.help], pull: pull({ headSha: "b2" }) }),
      T0 + 3 * HOUR,
    );
    assert.equal(q.phase, "review-wait");
  });
});

describe("場面の表 P（出来事の順・遅れ・落ち）", () => {
  const l = ledger([implemented()]);
  const base = observed({
    labels: [LABELS.auto, LABELS.inProgress],
    status: { name: "In progress", category: "started" },
  });

  it("P1: CI の成功が、後から付いたラベルの出来事より遅れて届く → 順に関わらず、今の姿で Approve 待ち", () => {
    const final = {
      ...base,
      labels: [...base.labels, "docs"],
      pull: pull({ ci: PASS(T0 + HOUR), review: PASS(T0 + 50 * MIN) }),
    };
    // ラベルの出来事で見直したときに、もう CI の成功が GitHub にあれば、その時点で Approve 待ち
    const onLabel = plan(l, final, T0 + HOUR + MIN);
    // 遅れて届いた CI の出来事で見直しても、同じ姿なので同じ答え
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
    // ラベルを外した
    const waiting = ledger([implemented()], [waitRow({ reason: "answer", since: T0 + HOUR })]);
    assert.equal(plan(waiting, { ...base, pull: pull() }, T0 + 5 * HOUR).phase, "review-wait");
    // チェックが通った
    assert.equal(
      plan(
        l,
        { ...base, pull: pull({ ci: PASS(T0 + HOUR), review: PASS(T0 + HOUR) }) },
        T0 + 5 * HOUR,
      ).phase,
      "approve-wait",
    );
    // マージされた（Issue はまだ開いている・もう閉じた）
    const merged = pull({ state: "merged", draft: false, closedAt: T0 + 2 * HOUR });
    const open = plan(l, { ...base, pull: merged }, T0 + 5 * HOUR);
    assert.equal(open.phase, "human-driven");
    assert.deepEqual(fires(open), []);
    assert.equal(plan(l, { ...base, open: false, pull: merged }, T0 + 5 * HOUR).phase, "done");
  });
});

describe("場面の表 B・E", () => {
  it("B3: 係の回が無いのに、Issue のブランチに PR が開いた（人のセッション）→ 人が進めている。起動しない", () => {
    const o = observed({
      labels: [LABELS.ready, LABELS.auto],
      pull: pull({ ci: FAIL(T0 + HOUR) }),
    });
    const p = plan(ledger(), o, T0 + 2 * HOUR);
    assert.equal(p.phase, "human-driven");
    assert.deepEqual(p.actions, []);
  });

  it("E1: 起動して 15 分取らない → 1 回めは出し直し、2 回めは人待ち（期限切れ）", () => {
    let l = ledger([run({ run: 1, job: "implement", claimedAt: null })]);
    let o = observed({ labels: [LABELS.ready, LABELS.auto] });
    const first = step(l, o, T0 + START_DEADLINE_MS + MIN);
    assert.equal(first.p.phase, "implementing");
    assert.deepEqual(first.p.actions.slice(0, 2), [
      { type: "end-run", issue: ISSUE, run: 1, end: "expired", at: T0 + START_DEADLINE_MS },
      { type: "fire", issue: ISSUE, run: 2, job: "implement", pr: null },
    ]);
    l = first.ledger;
    o = first.observed;
    const second = step(l, o, T0 + 2 * START_DEADLINE_MS + 2 * MIN);
    assert.equal(second.p.phase, "human-wait");
    assert.equal(second.p.wait, "expired");
    assert.deepEqual(fires(second.p), []);
    assert.deepEqual(firstOf(second.p, "labels")?.add, [LABELS.help]);
  });

  it("E1: 取って 20 分生存が無い → 1 回めは出し直し、2 回めは人待ち", () => {
    const claimed = run({ run: 1, job: "fix", pr: 20, claimedAt: T0 + MIN, aliveAt: T0 + 5 * MIN });
    const o = observed({ labels: [LABELS.auto, LABELS.inProgress], pull: pull({ ci: FAIL(T0) }) });
    const alive = plan(
      ledger([implemented(T0 - HOUR), claimed]),
      o,
      T0 + 5 * MIN + AI_DEADLINE_MS - MIN,
    );
    assert.equal(alive.phase, "fixing");
    assert.equal(alive.nextAt, T0 + 5 * MIN + AI_DEADLINE_MS);
    const first = step(ledger([implemented(T0 - HOUR), claimed]), o, T0 + 5 * MIN + AI_DEADLINE_MS);
    assert.equal(first.p.phase, "fixing");
    assert.deepEqual(fires(first.p), [{ type: "fire", issue: ISSUE, run: 2, job: "fix", pr: 20 }]);
    const later = first.ledger.runs.map((r) => (r.run === 2 ? { ...r, claimedAt: T0 + HOUR } : r));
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
    const p = plan(l, observed({ labels: [LABELS.ready, LABELS.auto] }), T0 + MAX_FIRE_WAIT_MS);
    assert.equal(p.phase, "human-wait");
    assert.equal(p.wait, "fire-failed");
  });

  it("E2: レビュー待ちが 4 時間動かない → レビューを起こし直す（今の rereview と同じ）。2 回めは人待ち", () => {
    const end = T0 + 30 * MIN;
    const o = observed({ labels: [LABELS.auto, LABELS.inProgress], pull: pull() });
    const before = plan(ledger([implemented()]), o, end + OUTSIDE_DEADLINE_MS - MIN);
    assert.equal(before.phase, "review-wait");
    assert.equal(before.nextAt, end + OUTSIDE_DEADLINE_MS);
    const first = step(ledger([implemented()]), o, end + OUTSIDE_DEADLINE_MS);
    assert.deepEqual(fires(first.p), [
      { type: "fire", issue: ISSUE, run: 2, job: "rereview", pr: 20 },
    ]);
    const second = plan(first.ledger, first.observed, end + 2 * OUTSIDE_DEADLINE_MS);
    assert.equal(second.phase, "human-wait");
    assert.equal(second.wait, "expired");
    // Pullfrog の合否はもう通っている（待っているのは CI）→ 起こし直しは無駄なので、すぐ人待ち
    const reviewed = plan(
      ledger([implemented()]),
      { ...o, pull: pull({ review: PASS(end) }) },
      end + OUTSIDE_DEADLINE_MS,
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
      { room: false },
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
      observed({ labels: [LABELS.auto, LABELS.inProgress], status: todo }),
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
      observed({
        labels: [LABELS.auto, LABELS.inProgress],
        status: { name: "Todo", category: "planned" },
      }),
      T0 + 2 * MIN,
    );
    const echo = plan(working, s.observed, T0 + 3 * MIN);
    assert.equal(echo.phase, "implementing");
    assert.deepEqual(echo.actions, []);
  });

  it("ステータスは分類で比べる（In progress と In review は同じ started なので、書き直さない）", () => {
    const o = observed({
      labels: [LABELS.auto, LABELS.inProgress],
      status: { name: "In progress", category: "started" },
      pull: pull(),
    });
    const p = plan(ledger([implemented()]), o, T0 + HOUR);
    assert.equal(p.phase, "review-wait");
    assert.deepEqual(p.actions, []);
  });
});

describe("流れ（台帳と今の姿を順に進める）", () => {
  it("合図 → 実装 → PR → 落ちた → 直し → 通った → Approve 待ち → マージ → 終わり", () => {
    let l = ledger();
    let o = observed({
      labels: [LABELS.ready, LABELS.auto],
      status: { name: "Backlog", category: "backlog" },
    });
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
    // 直しの回が終わる前に見直しても、同じ失敗に 2 度目の直しを頼まない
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
      pull: pull({ headSha: "b2", ci: PASS(T0 + 2 * HOUR), review: PASS(T0 + 2 * HOUR) }),
    }));
    go(T0 + 3 * HOUR, (x) => ({
      ...x,
      open: false,
      pull: { ...x.pull!, state: "merged", closedAt: T0 + 3 * HOUR },
    }));
    assert.deepEqual(phases, [
      "implement-wait",
      "implementing",
      "review-wait",
      "fix-wait",
      "review-wait",
      "approve-wait",
      "done",
    ]);
    assert.deepEqual(o.labels, [LABELS.auto]);
  });

  it("リファインメントの完了: implement:auto を写すことを出し、実装の待ちにする（入力としては人が付けたものと同じに読む）", () => {
    const refined = run({ run: 1, job: "refine", end: "refined", endedAt: T0 + 10 * MIN });
    const p = plan(ledger([refined]), observed({ labels: [LABELS.inProgress] }), T0 + 11 * MIN, {
      room: false,
    });
    assert.equal(p.phase, "implement-wait");
    assert.deepEqual(firstOf(p, "labels"), {
      type: "labels",
      issue: ISSUE,
      add: [LABELS.ready, LABELS.auto],
      remove: [LABELS.inProgress],
    });
    const interactive = plan(
      ledger([{ ...refined, end: "refined-interactive" }]),
      observed({ labels: [LABELS.inProgress] }),
      T0 + 11 * MIN,
    );
    assert.equal(interactive.phase, "human-driven");
    assert.deepEqual(firstOf(interactive, "labels")?.add, [LABELS.interactive]);
  });

  it("同じ台帳と今の姿には、いつも同じ答えを返す（時計を読まない）", () => {
    const l = ledger([implemented()]);
    const o = observed({ labels: [LABELS.auto], pull: pull({ ci: FAIL(T0 + HOUR) }) });
    assert.deepEqual(plan(l, o, T0 + 2 * HOUR), plan(l, o, T0 + 2 * HOUR));
  });
});
