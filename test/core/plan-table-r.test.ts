/**
 * 「今の姿を読んで決める」形の場面の表。どの場面も、台帳と今の姿を作って plan を呼び、状態の名前とすることを確かめる。
 * 時間の進む場面は、plan のすること（台帳と GitHub への書き込み）を当てた後の姿で、plan を順に呼ぶ。
 * plan には場面ごとの枝を足していない（src/director/core/plan.ts の先頭の「決め方」だけで通す）。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { plan, planAll } from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import type { ObservedPull } from "../../src/github/core/observe.ts";
import {
  T0,
  MIN,
  HOUR,
  ISSUE,
  check,
  PASS,
  FAIL,
  PENDING,
  GO,
  WORKING,
  pull,
  observed,
  run,
  waitRow,
  ledger,
  implemented,
  types,
  fires,
  firstOf,
  step,
} from "./support/plan-fixtures.ts";

describe("Ready の頼みのレビューの印", () => {
  it("Issue の危険度が review の線（risk:severe）以上なら、Ready の頼みにレビューの印を付ける", () => {
    const l = ledger([implemented()]);
    const passed = pull({ ci: PASS(T0 + HOUR), review: PASS(T0 + HOUR + MIN) });
    const severe = plan(
      l,
      observed({ labels: [...GO, "risk:severe"], pull: passed }),
      T0 + 2 * HOUR,
    );
    assert.equal(severe.phase, "approve-wait");
    assert.deepEqual(firstOf(severe, "ready"), {
      type: "ready",
      issue: ISSUE,
      pr: 20,
      sha: "a1",
      review: true,
    });
    const moderate = plan(
      l,
      observed({ labels: [...GO, "risk:moderate"], pull: passed }),
      T0 + 2 * HOUR,
    );
    assert.equal(firstOf(moderate, "ready")?.review, false);
  });
});

describe("場面の表 R（今の決まりでは戻れない・戻り先を誤る）", () => {
  it("R1: チェックの取り消しで人待ち → 人が流し直して両方が通った → Approve 待ち。state:needs-help を外し、Ready を頼む", () => {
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
    assert.deepEqual(firstOf(p, "ready"), {
      type: "ready",
      issue: ISSUE,
      pr: 20,
      sha: "a1",
      review: false,
    });
    assert.deepEqual(firstOf(p, "labels"), {
      type: "labels",
      issue: ISSUE,
      add: [LABELS.working],
      remove: [LABELS.help],
    });
  });

  it("R1: 取り消しのまま・流し直してまだ結果が出ていない → 人待ちのまま（通るまで自動では解かない）", () => {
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
    it(`R2: ${name}で人待ち → 人が手で直して両方が通った → Approve 待ち。state:needs-help を外す`, () => {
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
        add: [LABELS.working],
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

  it("R3: PR が通っているのに、人が state:needs-help を外した → Approve 待ち。起動しない。state:needs-help は付け直さない", () => {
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
        add: [LABELS.working],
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
});

describe("場面の表 R（今の決まりでは戻れない・戻り先を誤る）", () => {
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
});

describe("場面の表 R（今の決まりでは戻れない・戻り先を誤る）", () => {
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
      // 進め方のラベル next:implement も外す
      assert.deepEqual(firstOf(closing.p, "labels")?.remove.toSorted(), [
        LABELS.implement,
        LABELS.working,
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

  it("R7: state:needs-* を外したが合図が足りない → 人待ちのまま。足りないものを 1 回だけ出す（ラベルは付け直さない）", () => {
    const blocked = run({ run: 1, job: "implement", end: "blocked", endedAt: T0 + HOUR });
    const l = ledger([blocked], [waitRow({ reason: "answer", since: T0 + HOUR, run: 1 })]);
    const o = observed({ labels: [] });
    const s = step(l, o, T0 + 2 * HOUR);
    assert.equal(s.p.phase, "human-wait");
    assert.equal(s.p.wait, "missing");
    assert.deepEqual(firstOf(s.p, "tell"), {
      type: "tell",
      issue: ISSUE,
      missing: [LABELS.implement],
    });
    assert.ok(!types(s.p).includes("labels"));
    assert.deepEqual(fires(s.p), []);
    // もう一度見直しても、知らせは出さない（冪等）
    const again = step(s.ledger, s.observed, T0 + 3 * HOUR);
    assert.equal(again.p.phase, "human-wait");
    assert.deepEqual(again.p.actions, []);
    // 人が next:implement を付けた → 実装の待ち（問いの答えを持って、実装からやり直す）
    const resumed = plan(again.ledger, { ...again.observed, labels: GO }, T0 + 4 * HOUR);
    assert.equal(resumed.phase, "implement-wait");
    assert.deepEqual(
      fires(resumed).map((a) => a.job),
      ["implement"],
    );
  });

  it("R8: 実装中・レビュー待ちに next:human → 人が進めている。動いている回を降ろす。失敗が来ても起動しない", () => {
    const working = ledger([run({ run: 1, job: "implement" })]);
    const s = step(working, observed({ labels: [...WORKING, LABELS.human] }), T0 + 5 * MIN);
    assert.equal(s.p.phase, "human-driven");
    // AI の回が書いた state:working を外す（人が付けた next:human などには触らない）
    assert.deepEqual(s.p.actions, [
      { type: "end-run", issue: ISSUE, run: 1, end: "stopped", at: T0 + 5 * MIN },
      { type: "stop-run", issue: ISSUE, run: 1 },
      { type: "labels", issue: ISSUE, add: [], remove: [LABELS.working] },
    ]);
    assert.deepEqual(plan(s.ledger, s.observed, T0 + 6 * MIN).actions, []);
    const review = observed({
      labels: [...WORKING, LABELS.human],
      pull: pull({ ci: FAIL(T0 + HOUR) }),
    });
    const p2 = plan(ledger([implemented()]), review, T0 + 2 * HOUR);
    assert.equal(p2.phase, "human-driven");
    assert.deepEqual(fires(p2), []);
  });

  it("R8: 実装中・レビュー待ちに state:needs-help → 人待ち（人が止めた）。動いている回を降ろす。失敗が来ても起動しない", () => {
    const s = step(
      ledger([implemented()]),
      observed({ labels: [...WORKING, LABELS.help], pull: pull() }),
      T0 + HOUR,
    );
    assert.equal(s.p.phase, "human-wait");
    assert.equal(s.p.wait, "human");
    // 人が付けたもの（state:needs-help・next:implement）に触らない。AI の回が書いた state:working は外す
    assert.deepEqual(s.p.actions, [
      { type: "wait", issue: ISSUE, reason: "human", labelWritten: true, run: null, sha: "a1" },
      { type: "labels", issue: ISSUE, add: [], remove: [LABELS.working] },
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
