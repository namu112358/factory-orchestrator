/**
 * 「今の姿を読んで決める」形の場面の表。どの場面も、台帳と今の姿を作って plan を呼び、状態の名前とすることを確かめる。
 * 時間の進む場面は、plan のすること（台帳と GitHub への書き込み）を当てた後の姿で、plan を順に呼ぶ。
 * plan には場面ごとの枝を足していない（src/director/core/plan.ts の先頭の「決め方」だけで通す）。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { plan } from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { AI_DEADLINE_MS, MAX_FIXES, OUTSIDE_DEADLINE_MS } from "../../src/flow/core/rules.ts";
import type { ObservedPull } from "../../src/github/core/observe.ts";
import {
  T0,
  MIN,
  HOUR,
  ISSUE,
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

describe("止める指摘の場面（レビューで見つかったもの）", () => {
  it("指摘 1: リファインメントが問いで止まった後に人が答えた → リファインメントの待ちに戻る（実装しない・next:implement を付けない）", () => {
    const blocked = run({ run: 1, job: "refine", end: "blocked", endedAt: T0 + HOUR });
    const l = ledger([blocked], [waitRow({ reason: "answer", since: T0 + HOUR, run: 1 })]);
    const p = plan(l, observed({ labels: [] }), T0 + 2 * HOUR);
    assert.equal(p.phase, "refine-wait");
    assert.deepEqual(
      fires(p).map((a) => a.job),
      ["refine"],
    );
    assert.ok(!p.actions.some((a) => a.type === "labels" && a.add.includes(LABELS.implement)));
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
      { ...closing.observed, open: true, labels: [] },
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

  it("オーケストレーターが一度も見ないうちに閉じた PR（開いた出来事が落ちた）→ この回が作った PR として、PR が閉じた人待ちにする", () => {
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
});

describe("止める指摘の場面（レビューで見つかったもの）", () => {
  it("指摘 3: Worker の時計が GitHub より遅れていても、Ready の失敗の人待ちは解けない（時刻を比べない）", () => {
    // 人待ちに入った時刻（Worker の時計）より、チェックの完了（GitHub の時刻）が 3 秒後に見える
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

  it("宛先違いで断られた直しの回は、直しの回数に入れず、人が解いたら同じ頭でも頼み直す", () => {
    const at = (n: number) => T0 + n * HOUR;
    const fixes = [
      run({ run: 2, job: "fix", pr: 20, sha: "f2", end: "fixed", endedAt: at(2) }),
      run({ run: 3, job: "fix", pr: 20, sha: "f3", end: "fixed", endedAt: at(3) }),
      run({ run: 4, job: "fix", pr: 20, sha: "f4", end: "fire-mismatch", endedAt: at(4) }),
    ];
    const failing = pull({ headSha: "f4", ci: FAIL(T0) });
    const refused = ledger([implemented(), ...fixes]);
    const waiting = step(refused, observed({ labels: WORKING, pull: failing }), at(4));
    assert.equal(waiting.p.wait, "fire-mismatch");
    const written = {
      ...waiting.ledger,
      waits: waiting.ledger.waits.map((w) => ({ ...w, labelWrittenAt: at(4) })),
    };
    const released = plan(written, observed({ labels: WORKING, pull: failing }), at(5));
    assert.equal(released.phase, "fix-wait");
    assert.equal(released.job, "fix");
  });
});

describe("始まらずに終わった直しの回の人待ちを、人が解く", () => {
  const at = T0 + 10 * HOUR;
  const FIXABLE = [
    ["衝突", { conflict: true }],
    ["落ちた検査", { ci: FAIL(T0) }],
    ["変更の要求", { changesRequestedAt: T0 }],
  ] as const;
  const unstarted = (n: number, end: "expired" | "fire-failed") =>
    run({ run: n, job: "fix", pr: 20, sha: "a1", claimedAt: null, end, endedAt: at });
  /** レビューが通っていて、外の番の期限を過ぎた姿 */
  const seen = (over: Partial<ObservedPull>) =>
    observed({ labels: WORKING, pull: pull({ ci: PASS(T0), review: PASS(T0), ...over }) });
  /** 人待ちに入り、ラベルを書き終えたところ */
  const stopped = (end: "expired" | "fire-failed", over: Partial<ObservedPull>) => {
    const fixes = end === "expired" ? [unstarted(2, end), unstarted(3, end)] : [unstarted(2, end)];
    const waiting = step(ledger([implemented(), ...fixes]), seen(over), at);
    assert.equal(waiting.p.wait, end);
    assert.ok(waiting.observed.labels.includes(LABELS.help));
    return waiting;
  };

  for (const end of ["expired", "fire-failed"] as const) {
    for (const [name, over] of FIXABLE) {
      it(`${end}・${name}: 解くまでは頼まず、解いたら同じ頭でも頼み直す`, () => {
        const waiting = stopped(end, over);
        const still = plan(waiting.ledger, waiting.observed, at + 5 * HOUR);
        assert.deepEqual([still.wait, fires(still)], [end, []]);

        const released = plan(waiting.ledger, seen(over), at + 5 * HOUR);
        assert.deepEqual([released.phase, released.wait], ["fix-wait", null]);
        assert.deepEqual(
          fires(released).map((a) => [a.job, a.pr, a.sha]),
          [["fix", 20, "a1"]],
        );
        assert.equal(firstOf(released, "wait"), undefined);
      });
    }

    it(`${end}: 直しが要らない姿で解いたら、人待ちを立て直さず、解いた時刻から外の番の期限まで待つ`, () => {
      const waiting = stopped(end, { conflict: true });
      const now = at + 5 * HOUR;
      const released = step(waiting.ledger, seen({ ci: PENDING }), now);
      assert.deepEqual([released.p.phase, released.p.wait], ["review-wait", null]);
      assert.equal(released.p.nextAt, now + OUTSIDE_DEADLINE_MS);
      assert.equal(firstOf(released.p, "wait"), undefined);
      assert.ok(!released.observed.labels.includes(LABELS.help));
      // 書き終えた後の見直しでも、同じ時刻まで待つ
      const next = plan(released.ledger, released.observed, now + MIN);
      assert.equal(next.nextAt, now + OUTSIDE_DEADLINE_MS);
    });
  }

  for (const end of ["expired", "fire-failed"] as const) {
    it(`${end}: 直しの上限の回数を超えてくり返し解いても、直しを終えた回に数えず、解くたびに 1 回だけ頼む`, () => {
      const over = { conflict: true };
      let l = stopped(end, over).ledger;
      for (let n = 1; n <= MAX_FIXES + 2; n++) {
        const now = at + n * 5 * HOUR;
        const released = step(l, seen(over), now);
        assert.deepEqual(
          fires(released.p).map((a) => [a.job, a.sha]),
          [["fix", "a1"]],
          `${n} 回め`,
        );
        const runs = released.ledger.runs.map((r) =>
          r.end === null ? { ...r, end, endedAt: now + HOUR } : r,
        );
        const again = step({ ...released.ledger, runs }, released.observed, now + HOUR);
        assert.deepEqual([again.p.wait, fires(again.p)], [end, []], `${n} 回め`);
        l = again.ledger;
      }
    });

    it(`${end}: 見直しの回も、解くまでは頼まず、解いたら同じ頭で見直しを頼み直す`, () => {
      const over = { conflict: true, changesRequestedAt: T0 };
      const fixes = Array.from({ length: MAX_FIXES }, (_, i) => ({
        ...unstarted(i + 2, end),
        sha: `old${i}`,
        end: "fixed" as const,
      }));
      const count = end === "expired" ? 2 : 1;
      const lost = Array.from({ length: count }, (_, i) => ({
        ...unstarted(MAX_FIXES + 2 + i, end),
        job: "reassess" as const,
      }));
      const waiting = step(ledger([implemented(), ...fixes, ...lost]), seen(over), at);
      assert.deepEqual([waiting.p.wait, fires(waiting.p)], [end, []]);

      const released = plan(waiting.ledger, seen(over), at + 5 * HOUR);
      assert.deepEqual(
        fires(released).map((a) => [a.job, a.pr, a.sha]),
        [["reassess", 20, "a1"]],
      );
    });

    it(`${end}: PR が通って自動で解けた後に、同じ頭で衝突したら、直しを頼む`, () => {
      const waiting = stopped(end, { conflict: true });
      const passed = seen({});
      const freed = step(waiting.ledger, { ...passed, labels: waiting.observed.labels }, at + HOUR);
      assert.ok(firstOf(freed.p, "unwait"));
      assert.deepEqual(fires(freed.p), []);

      const conflicted = plan(freed.ledger, seen({ conflict: true }), at + 2 * HOUR);
      assert.deepEqual(
        fires(conflicted).map((a) => [a.job, a.pr, a.sha]),
        [["fix", 20, "a1"]],
      );
    });
  }

  it("頼み直した回も期限切れなら、また人待ちになり、人が解くまで起動しない", () => {
    const waiting = stopped("expired", { conflict: true });
    const again = step(waiting.ledger, seen({ conflict: true }), at + 5 * HOUR);
    assert.equal(fires(again.p).length, 1);
    const expired = step(again.ledger, again.observed, at + 7 * HOUR);
    assert.equal(expired.ledger.runs.at(-1)?.end, "expired");
    assert.deepEqual([expired.p.wait, fires(expired.p)], ["expired", []]);
    const still = plan(expired.ledger, expired.observed, at + 20 * HOUR);
    assert.deepEqual([still.wait, fires(still)], ["expired", []]);
  });
});

describe("親のレビューの止める指摘・止めない指摘（cebd40f の後）", () => {
  for (const [name, stopLabels] of [
    ["state:needs-help", [LABELS.help]],
    ["next:human", [LABELS.human]],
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
        { type: "labels", issue: ISSUE, add: [], remove: [LABELS.working] },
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
});

describe("親のレビューの止める指摘・止めない指摘（cebd40f の後）", () => {
  it("解いた人待ちのラベルを外し終えるまでは、残ったラベルを「人が止めた」と読まない", () => {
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

  for (const [name, seen] of [
    ["next:human が付いた", { labels: [...WORKING, LABELS.human] }],
    ["state:needs-help が付いた", { labels: [...WORKING, LABELS.help] }],
    ["Issue が閉じた", { open: false, labels: WORKING }],
  ] as const) {
    it(`PR が開いたまま、起こし直しの回が終わっていないときに人が止めた（${name}）→ 起こし直しの回は降ろさない`, () => {
      const at = T0 + 5 * HOUR;
      const rereview = run({ run: 2, job: "rereview", pr: 20, sha: "a1", requestedAt: at });
      const p = plan(
        ledger([implemented(), rereview]),
        observed({ ...seen, pull: pull() }),
        at + MIN,
      );
      assert.ok(!types(p).includes("end-run"));
      assert.ok(!types(p).includes("stop-run"));
    });
  }

  it("人が state:needs-* を外したが next:implement が無い → 人待ちのまま、足りないもの（next:implement）を 1 回知らせる", () => {
    const blocked = run({ run: 1, job: "implement", end: "blocked", endedAt: T0 + HOUR });
    const l = ledger([blocked], [waitRow({ reason: "answer", since: T0 + HOUR, run: 1 })]);
    const s = step(l, observed({ labels: [] }), T0 + 2 * HOUR);
    assert.equal(s.p.phase, "human-wait");
    assert.deepEqual(firstOf(s.p, "tell")?.missing, ["next:implement"]);
    assert.deepEqual(plan(s.ledger, s.observed, T0 + 2 * HOUR + 3 * MIN).actions, []);
    const back = plan(s.ledger, { ...s.observed, labels: GO }, T0 + 2 * HOUR + 3 * MIN);
    assert.equal(back.phase, "implement-wait");
  });
});

describe("宛先違いで断られた起こし直し", () => {
  const unmoved = () => {
    const at = T0 + 5 * HOUR;
    const rereview = run({
      run: 2,
      job: "rereview",
      pr: 20,
      sha: "a1",
      requestedAt: at,
    });
    return plan(
      ledger([implemented(), rereview]),
      observed({ labels: WORKING, pull: pull() }),
      at + OUTSIDE_DEADLINE_MS,
    );
  };
  const released = () => {
    const reason = "fire-mismatch";
    const at = T0 + 5 * HOUR;
    const l = ledger(
      [
        implemented(),
        run({
          run: 2,
          job: "rereview",
          pr: 20,
          sha: "a1",
          requestedAt: at,
          end: reason,
          endedAt: at,
        }),
      ],
      [
        waitRow({
          reason,
          run: 2,
          since: at,
          sha: "a1",
          labelWrittenAt: at,
          releasedAt: at + HOUR,
          labelClearedAt: at + HOUR,
        }),
      ],
    );
    const now = at + HOUR + OUTSIDE_DEADLINE_MS;
    return plan(l, observed({ labels: WORKING, pull: pull() }), now);
  };

  it("回数に数えず、人が解いた後も動かなければ、もう一度起こす", () => {
    assert.deepEqual(
      fires(released()).map((a) => a.job),
      ["rereview"],
    );
  });

  it("断られていない起こし直しは、今までどおり数え、動かなければ人待ちにする", () => {
    assert.deepEqual(fires(unmoved()), []);
    assert.equal(unmoved().wait, "expired");
  });
});

describe("閉じた Issue の後始末・見た頭の記録・人待ちのラベルの書き終え", () => {
  it("動いている実装の回と、解いていない人待ちがあるまま Issue が閉じた → 回を降ろし、人待ちを解いてから、まとまりを閉じる", () => {
    const now = T0 + 5 * MIN;
    const p = plan(
      ledger(
        [run({ run: 1, job: "implement" })],
        [waitRow({ reason: "human", since: T0 + 2 * MIN })],
      ),
      observed({ open: false, labels: [...WORKING, LABELS.help] }),
      now,
    );
    assert.equal(p.phase, "done");
    assert.deepEqual(
      p.actions.filter((a) => a.type !== "labels"),
      [
        { type: "end-run", issue: ISSUE, run: 1, end: "stopped", at: now },
        { type: "stop-run", issue: ISSUE, run: 1 },
        { type: "unwait", issue: ISSUE, labelCleared: false },
        { type: "close", issue: ISSUE },
      ],
    );
  });

  it("回が無く、解いた人待ちだけがあるまま Issue が閉じた → まとまりを閉じる", () => {
    const released = waitRow({ reason: "human", since: T0, releasedAt: T0 + HOUR });
    const p = plan(ledger([], [released]), observed({ open: false }), T0 + 2 * HOUR);
    assert.deepEqual(p.actions, [{ type: "close", issue: ISSUE }]);
  });

  it("別の PR の番号で、同じ commit を見た記録だけがある → 今の PR の頭を、初めて見たものとして記録する", () => {
    const l = ledger([implemented()], [], {
      heads: [{ pr: 19, sha: "a1", firstSeenAt: T0 + 30 * MIN }],
    });
    const p = plan(l, observed({ labels: WORKING, pull: pull() }), T0 + HOUR);
    assert.deepEqual(firstOf(p, "see-head"), { type: "see-head", issue: ISSUE, pr: 20, sha: "a1" });
    assert.equal(p.nextAt, T0 + HOUR + OUTSIDE_DEADLINE_MS);
  });

  it("リファインメントを終えた後に、着手の合図が無い → 書くラベルの無い人待ちなので、書き終えたものとして記録する", () => {
    const refined = run({ run: 1, job: "refine", end: "refined", endedAt: T0 + HOUR });
    const p = plan(ledger([refined]), observed(), T0 + 2 * HOUR);
    assert.equal(p.wait, "missing");
    assert.equal(firstOf(p, "wait")?.labelWritten, true);
  });

  it("止まったチェックの人待ちの原因が消え、state:needs-help が残ったまま、開き直しただけの PR で人待ちに入る → 残ったラベルを、書き終えたものとして記録する", () => {
    const halted = waitRow({ reason: "check-halted", since: T0 + HOUR, sha: "a1" });
    const p = plan(
      ledger([implemented()], [halted]),
      observed({
        labels: [...WORKING, LABELS.help],
        pull: pull({
          ci: PASS(T0 + 3 * HOUR),
          review: PASS(T0 + 3 * HOUR),
          reopenedAt: T0 + 2 * HOUR,
        }),
      }),
      T0 + 4 * HOUR,
    );
    assert.equal(p.wait, "reopened");
    assert.deepEqual(firstOf(p, "unwait"), { type: "unwait", issue: ISSUE, labelCleared: false });
    assert.equal(firstOf(p, "wait")?.labelWritten, true);
  });
});

describe("起動の書き込みに載せる PR と頭", () => {
  it("開いた PR があるまま、期限切れの実装を出し直す → PR に向けない仕事なので、pr は null（頭は載せる）", () => {
    const expired = run({ run: 1, job: "implement", end: "expired", endedAt: T0 + HOUR });
    const p = plan(ledger([expired]), observed({ labels: WORKING, pull: pull() }), T0 + HOUR);
    assert.deepEqual(fires(p), [
      { type: "fire", issue: ISSUE, run: 2, job: "implement", pr: null, sha: "a1" },
    ]);
  });

  it("閉じた PR が見えているまま、実装・直しを起動する → pr と sha は null", () => {
    const seen = observed({
      labels: WORKING,
      pull: pull({ state: "closed", closedAt: T0 + 2 * HOUR }),
    });
    const now = T0 + 4 * HOUR;
    const released = waitRow({
      reason: "pr-closed",
      since: T0 + 2 * HOUR,
      sha: "a1",
      releasedAt: T0 + 3 * HOUR,
    });
    assert.deepEqual(fires(plan(ledger([implemented()], [released]), seen, now)), [
      { type: "fire", issue: ISSUE, run: 2, job: "implement", pr: null, sha: null },
    ]);
    // 直しは PR に向けた仕事。別の PR を直していた回が切れ、見えているのは閉じた PR
    const other = { ...implemented(), madePr: 19 };
    const fix = run({ run: 2, job: "fix", pr: 19, sha: "f1", end: "expired", endedAt: now });
    assert.deepEqual(fires(plan(ledger([other, fix]), seen, now)), [
      { type: "fire", issue: ISSUE, run: 3, job: "fix", pr: null, sha: null },
    ]);
  });
});

describe("閉じた PR が見えていて、次の実装の回が動いている", () => {
  const claimedAt = T0 + 4 * HOUR;
  const l = ledger(
    [implemented(), run({ run: 2, job: "implement", requestedAt: claimedAt - MIN, claimedAt })],
    [
      waitRow({
        reason: "pr-closed",
        since: T0 + 2 * HOUR,
        sha: "a1",
        releasedAt: T0 + 3 * HOUR,
      }),
    ],
  );
  const seen = observed({
    labels: WORKING,
    pull: pull({ state: "closed", closedAt: T0 + 2 * HOUR }),
  });
  const due = claimedAt + AI_DEADLINE_MS;

  it("期限の前 → 回を進行中と数え、期限に見直す", () => {
    const p = plan(l, seen, due - MIN);
    assert.equal(p.phase, "implementing");
    assert.equal(p.nextAt, due);
  });

  it("期限を過ぎた → 回を期限切れで終える", () => {
    assert.deepEqual(firstOf(plan(l, seen, due), "end-run"), {
      type: "end-run",
      issue: ISSUE,
      run: 2,
      end: "expired",
      at: due,
    });
  });
});

describe("レビュー待ちの期限と、レビューの起こし直し", () => {
  const seenAt = T0 + 30 * MIN;
  const at = T0 + 2 * HOUR;
  const o = observed({ labels: WORKING, pull: pull() });
  const rereview = { run: 2, job: "rereview", pr: 20, sha: "a1" } as const;

  for (const [name, times] of [
    ["頼んだ", { requestedAt: at, claimedAt: null }],
    ["取った", { requestedAt: at - MIN, claimedAt: at }],
    [
      "終わった",
      { job: "fix", requestedAt: at - 2 * MIN, claimedAt: at - MIN, end: "fixed", endedAt: at },
    ],
  ] as const) {
    it(`今の頭に向けた回を${name}時刻が、頭を初めて見た時刻より新しい → 期限は、${name}時刻から数える`, () => {
      const p = plan(ledger([implemented(), run({ ...rereview, ...times })]), o, at + MIN);
      assert.equal(p.phase, "review-wait");
      assert.equal(p.nextAt, at + OUTSIDE_DEADLINE_MS);
    });
  }

  it("前の頭に向けた起こし直しの回は、今の頭の期限にも、起こし直しの回数にも数えない", () => {
    const old = run({ ...rereview, sha: "a0", requestedAt: at, claimedAt: at });
    const l = ledger([implemented(), old]);
    const due = seenAt + OUTSIDE_DEADLINE_MS;
    assert.equal(plan(l, o, due - MIN).nextAt, due);
    assert.deepEqual(
      fires(plan(l, o, due)).map((a) => a.job),
      ["rereview"],
    );
  });

  it("レビューを起こし直す → 次の見直しは、今から OUTSIDE_DEADLINE_MS 後", () => {
    const now = seenAt + OUTSIDE_DEADLINE_MS + HOUR;
    const p = plan(ledger([implemented()]), o, now);
    assert.equal(p.phase, "review-wait");
    assert.equal(fires(p).length, 1);
    assert.equal(p.nextAt, now + OUTSIDE_DEADLINE_MS);
  });

  it("起こし直しの上限で人待ちに入り、人が同じ頭で解いた → 出し直さず、レビュー待ちのまま", () => {
    const l = ledger([implemented(), run({ ...rereview, requestedAt: at })]);
    const expiredAt = at + OUTSIDE_DEADLINE_MS;
    const waiting = step(l, o, expiredAt);
    assert.equal(waiting.p.wait, "expired");
    assert.equal(firstOf(waiting.p, "wait")?.sha, "a1");
    // 人が理由のラベルを外した
    const released = step(waiting.ledger, o, expiredAt + HOUR);
    assert.equal(released.p.phase, "review-wait");
    assert.ok(types(released.p).includes("unwait"));
    const later = plan(released.ledger, o, expiredAt + HOUR + OUTSIDE_DEADLINE_MS);
    assert.equal(later.phase, "review-wait");
    assert.equal(later.wait, null);
    assert.deepEqual(fires(later), []);
  });
});
