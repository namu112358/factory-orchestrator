/**
 * 溜め置きの上限と、書く量の絞りの判定（src/d1/core/throttle.ts）。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DIRECTOR_USAGE_DEFAULTS } from "../../src/d1/core/sql-usage.ts";
import {
  isFineRecord,
  isThrottled,
  nextThrottle,
  outboxAdmit,
  parseThrottle,
  THROTTLE_RATIO_DEFAULT,
} from "../../src/d1/core/throttle.ts";

const NAMES = { outboxLimit: "DIRECTOR_OUTBOX_LIMIT", throttleRatio: "DIRECTOR_THROTTLE_RATIO" };
const T = Date.UTC(2026, 11, 16, 9);
const NEXT_DAY = Date.UTC(2026, 11, 17, 0, 0, 0, 0);

describe("設定の読み取り", () => {
  it("無ければ、溜め置きの上限は 1 日の書き込みの上限の 10%・しきい値は 0.9", () => {
    const { limits, problems } = parseThrottle(
      { outboxLimit: undefined, throttleRatio: undefined },
      100_000,
      NAMES,
    );
    assert.deepEqual(limits, { outboxLimit: 10_000, throttleRatio: 0.9 });
    assert.equal(THROTTLE_RATIO_DEFAULT, 0.9);
    assert.deepEqual(problems, []);
  });

  it("書き込みの上限が小さくても、溜め置きの上限は 1 行より下にならない", () => {
    const { limits } = parseThrottle(
      { outboxLimit: undefined, throttleRatio: undefined },
      5,
      NAMES,
    );
    assert.equal(limits.outboxLimit, 1);
  });

  it("値を置けば、その値を使う", () => {
    const { limits, problems } = parseThrottle(
      { outboxLimit: " 250 ", throttleRatio: "0.95" },
      100_000,
      NAMES,
    );
    assert.deepEqual(limits, { outboxLimit: 250, throttleRatio: 0.95 });
    assert.deepEqual(problems, []);
  });

  it("合わない値（数でない・0 以下・上限が整数でない）は既定を使い、名前を出す", () => {
    const { limits, problems } = parseThrottle(
      { outboxLimit: "1.5", throttleRatio: "0" },
      100_000,
      NAMES,
    );
    assert.deepEqual(limits, { outboxLimit: 10_000, throttleRatio: 0.9 });
    assert.deepEqual(problems, [
      "DIRECTOR_OUTBOX_LIMIT が正の整数ではありません",
      "DIRECTOR_THROTTLE_RATIO が正の数ではありません",
    ]);
    assert.deepEqual(
      parseThrottle({ outboxLimit: "abc", throttleRatio: "x" }, 100_000, NAMES).problems.length,
      2,
    );
  });
});

describe("溜め置きに積むか", () => {
  it("細かい記録は、受け口が D1 に書けなかった記録（d1）だけ", () => {
    assert.equal(isFineRecord("d1"), true);
    for (const kind of ["transition", "action", "run-end", "claim", "done", "fire", "plan"]) {
      assert.equal(isFineRecord(kind), false, kind);
    }
  });

  it("細かい記録は、上限に達するまで積み、達したら積まない", () => {
    assert.equal(outboxAdmit("d1", 9, 10, false), "admit");
    assert.equal(outboxAdmit("d1", 10, 10, false), "over-limit");
    assert.equal(outboxAdmit("d1", 11, 10, false), "over-limit");
  });

  it("細かい記録は、絞っている間は送り待ちが空でも積まない", () => {
    assert.equal(outboxAdmit("d1", 0, 10, true), "throttled");
  });

  it("番を変える記録は、上限を超えても絞っていても積む", () => {
    for (const kind of ["transition", "action", "claim", "done", "fire"]) {
      assert.equal(outboxAdmit(kind, 1_000, 10, true), "admit", kind);
      assert.equal(outboxAdmit(kind, 1_000, 10, false), "admit", kind);
    }
  });
});

describe("書く量の絞り", () => {
  const input = (now: number, written: number) => ({
    now,
    written,
    writtenLimit: 100_000,
    throttleRatio: 0.9,
  });

  it("割合がしきい値を超えたら、その日の絞りに入る（ちょうどしきい値は入らない）", () => {
    assert.equal(nextThrottle(null, input(T, 90_000)), null);
    assert.deepEqual(nextThrottle(null, input(T, 90_001)), { day: "2026-12-16", since: T });
  });

  it("既定の値では、1 日 12 万行でも絞らず、90 万行を超えたら絞る", () => {
    const { writtenLimit } = DIRECTOR_USAGE_DEFAULTS;
    const by = (written: number) =>
      nextThrottle(null, {
        now: T,
        written,
        writtenLimit,
        throttleRatio: THROTTLE_RATIO_DEFAULT,
      });
    assert.equal(by(120_000), null);
    assert.equal(by(900_000), null);
    assert.deepEqual(by(900_001), { day: "2026-12-16", since: T });
  });

  it("絞りに入ったら、割合が下がって見えても日が替わるまで絞り続ける", () => {
    const state = { day: "2026-12-16", since: T };
    assert.equal(nextThrottle(state, input(T + 3_600_000, 0)), state);
    assert.equal(isThrottled(state, Date.UTC(2026, 11, 16, 23, 59, 59, 999)), true);
  });

  it("日が替わったら戻す（新しい日の割合がしきい値より下なら null）", () => {
    const state = { day: "2026-12-16", since: T };
    assert.equal(isThrottled(state, NEXT_DAY), false);
    assert.equal(nextThrottle(state, input(NEXT_DAY, 10)), null);
  });

  it("上限が無い（0 以下）なら絞らない", () => {
    assert.equal(nextThrottle(null, { ...input(T, 1_000_000), writtenLimit: 0 }), null);
    assert.equal(isThrottled(null, T), false);
  });
});
