/**
 * 自動の PR の直しが問いを残して blocked で止まった後、人が答えたら、push しなくても同じ頭で直しを続ける（Issue #1759）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { type Ledger, plan, type RunRow } from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { MAX_FIXES, OUTSIDE_DEADLINE_MS } from "../../src/flow/core/rules.ts";
import type { Observed, ObservedPull } from "../../src/github/core/observe.ts";
import {
  FAIL,
  firstOf,
  fires,
  HOUR,
  implemented,
  ledger,
  MIN,
  observed,
  PASS,
  PENDING,
  pull,
  run,
  step,
  T0,
  WORKING,
} from "./support/plan-fixtures.ts";

const AT = T0 + 10 * HOUR;
const CONFLICT = { conflict: true };
const FIXABLE = [
  ["衝突", CONFLICT],
  ["落ちた検査", { ci: FAIL(T0) }],
  ["変更の要求", { changesRequestedAt: T0 }],
  ["列のテスト", { queueFailed: true, draft: false }],
] as const;

/** レビューが通っていて、外の番の期限を過ぎた姿 */
const seen = (over: Partial<ObservedPull>, labels: string[] = WORKING): Observed =>
  observed({ labels, pull: pull({ ci: PASS(T0), review: PASS(T0), ...over }) });

const fixRun = (n: number, o: Partial<RunRow> = {}): RunRow =>
  run({ run: n, job: "fix", pr: 20, sha: "a1", end: "blocked", endedAt: AT, ...o });

/** 答え待ちに入り、ラベルを書き終えたところ */
function stopped(over: Partial<ObservedPull>, runs: RunRow[] = [fixRun(2)]) {
  const waiting = step(ledger([implemented(), ...runs]), seen(over), AT);
  assert.equal(waiting.p.wait, "answer");
  assert.ok(waiting.observed.labels.includes(LABELS.answer));
  return waiting;
}

/** 答えのコメントが届いた台帳（ラベルはまだ付いている） */
const answered = (l: Ledger, at: number): Ledger => ({
  ...l,
  waits: l.waits.map((w) => (w.releasedAt === null ? { ...w, answeredAt: at } : w)),
});

/** 頼まれた回を blocked で終える */
const blockLast = (l: Ledger, at: number): Ledger => ({
  ...l,
  runs: l.runs.map((r) => (r.end === null ? { ...r, end: "blocked" as const, endedAt: at } : r)),
});

const jobs = (p: ReturnType<typeof plan>) => fires(p).map((a) => [a.job, a.pr, a.sha]);

describe("blocked で止まった自動の PR の直しに、人が答える", () => {
  const now = AT + 5 * HOUR;

  for (const [name, over] of FIXABLE) {
    it(`${name}: 答えるまでは頼まず、答えのコメントでもラベルを外しても、同じ頭で 1 回だけ頼む`, () => {
      const waiting = stopped(over);
      const still = plan(waiting.ledger, waiting.observed, now);
      assert.deepEqual([still.wait, jobs(still)], ["answer", []]);

      const commented = step(answered(waiting.ledger, now), waiting.observed, now);
      const unlabelled = step(waiting.ledger, seen(over), now);
      for (const released of [commented, unlabelled]) {
        assert.deepEqual([released.p.phase, released.p.wait], ["fix-wait", null]);
        assert.deepEqual(jobs(released.p), [["fix", 20, "a1"]]);
        assert.ok(!released.observed.labels.includes(LABELS.answer));
        const next = plan(released.ledger, released.observed, now + MIN);
        assert.deepEqual([next.phase, jobs(next)], ["fixing", []]);
      }
    });
  }

  it("頼み直した回も blocked なら、また答え待ちになり、答えるまで起動しない", () => {
    const again = step(answered(stopped(CONFLICT).ledger, now), seen(CONFLICT), now);
    const l = blockLast(again.ledger, now + HOUR);
    const waiting = step(l, again.observed, now + HOUR);
    assert.deepEqual([waiting.p.wait, jobs(waiting.p)], ["answer", []]);
    const still = plan(waiting.ledger, waiting.observed, now + 20 * HOUR);
    assert.deepEqual([still.wait, jobs(still)], ["answer", []]);
  });

  it("頼み直した回が頭を替えずに直しを終えたら、同じ頭にはもう頼まない", () => {
    const again = step(answered(stopped(CONFLICT).ledger, now), seen(CONFLICT), now);
    const runs = again.ledger.runs.map((r) =>
      r.end === null ? { ...r, end: "fixed" as const, endedAt: now + HOUR } : r,
    );
    const p = plan({ ...again.ledger, runs }, again.observed, now + 2 * HOUR);
    assert.deepEqual([p.phase, jobs(p)], ["review-wait", []]);
  });

  it("blocked の回も直しの回数に数え、上限に達した後の答えでは、直しでなく見直しを頼む", () => {
    const over = { ci: FAIL(T0) };
    const old = Array.from({ length: MAX_FIXES - 1 }, (_, i) =>
      fixRun(i + 2, { sha: `old${i}`, end: "fixed" }),
    );
    const waiting = stopped(over, [...old, fixRun(MAX_FIXES + 1)]);
    const p = plan(answered(waiting.ledger, now), waiting.observed, now);
    assert.deepEqual(jobs(p), [["reassess", 20, "a1"]]);
  });

  it("直しが要らない姿で答えたら、人待ちに戻さず、答えた時刻から外の番の期限まで待つ", () => {
    const waiting = stopped(CONFLICT);
    const p = plan(waiting.ledger, seen({ ci: PENDING }), now);
    assert.deepEqual([p.phase, p.wait, jobs(p)], ["review-wait", null, []]);
    assert.equal(p.nextAt, now + OUTSIDE_DEADLINE_MS);
    assert.equal(firstOf(p, "wait"), undefined);
  });
});
