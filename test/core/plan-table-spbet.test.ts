/**
 * 「今の姿を読んで決める」形の場面の表。どの場面も、台帳と今の姿を作って plan を呼び、状態の名前とすることを確かめる。
 * 時間の進む場面は、plan のすること（台帳と GitHub への書き込み）を当てた後の姿で、plan を順に呼ぶ。
 * plan には場面ごとの枝を足していない（src/director/core/plan.ts の先頭の「決め方」だけで通す）。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { plan } from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import {
  AI_DEADLINE_MS,
  MAX_FIRE_WAIT_MS,
  OUTSIDE_DEADLINE_MS,
  START_DEADLINE_MS,
} from "../../src/flow/core/rules.ts";
import type { Observed } from "../../src/github/core/observe.ts";
import {
  T0,
  MIN,
  HOUR,
  ISSUE,
  PASS,
  FAIL,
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
    // 係の PR がマージされ、Issue が開いたまま: 人待ち pr-merged で知らせる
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
    // status:ready は Issue の状態（整った）なので、着手では外さない。閉じたときに、implement:auto と一緒に外す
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
