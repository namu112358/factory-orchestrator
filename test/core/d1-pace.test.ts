import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  d1DrainEndsAt,
  d1Take,
  d1WriteAllowed,
  d1WriteRowsPerHour,
  DEFAULT_D1_WRITE_ROWS_PER_HOUR,
  HOUR_MS,
} from "../../src/d1/core/d1-pace.ts";

/** 時間帯の途中の時刻（10 時 15 分） */
const T = 10 * HOUR_MS + 15 * 60_000;

describe("d1WriteRowsPerHour（Issue #284）", () => {
  it("既定は 1 日 10 万行の 5%", () => {
    assert.equal(DEFAULT_D1_WRITE_ROWS_PER_HOUR, 5_000);
    assert.equal(d1WriteRowsPerHour({}), 5_000);
  });

  it("数なら、その値", () => {
    assert.equal(d1WriteRowsPerHour({ D1_WRITE_ROWS_PER_HOUR: "1000" }), 1_000);
    assert.equal(d1WriteRowsPerHour({ D1_WRITE_ROWS_PER_HOUR: " 1 " }), 1);
  });

  it("数でない・1 未満の値は既定に戻す", () => {
    for (const raw of ["", "0", "-5", "1.5", "abc", "1e3", "99999999999999999999"]) {
      assert.equal(d1WriteRowsPerHour({ D1_WRITE_ROWS_PER_HOUR: raw }), 5_000, raw);
    }
  });
});

describe("d1WriteAllowed（Issue #284）", () => {
  it("上限までは書ける", () => {
    assert.deepEqual(d1WriteAllowed(0, 1_000, 50, T), { ok: true });
    assert.deepEqual(d1WriteAllowed(950, 1_000, 50, T), { ok: true });
  });

  it("上限に届くと書けず、次の時間帯の始まりを返す", () => {
    assert.deepEqual(d1WriteAllowed(1_000, 1_000, 1, T), { ok: false, nextAt: 11 * HOUR_MS });
    assert.deepEqual(d1WriteAllowed(960, 1_000, 50, T), { ok: false, nextAt: 11 * HOUR_MS });
  });
});

describe("d1Take（Issue #284）", () => {
  it("この時間帯の残りの枠に収まる分だけ取る", () => {
    assert.deepEqual(d1Take(0, 1_000, [1, 1, 1], T), { take: 3, nextAt: null });
    assert.deepEqual(d1Take(998, 1_000, [1, 1, 1], T), { take: 2, nextAt: null });
    assert.deepEqual(d1Take(990, 1_000, [5, 3, 4], T), { take: 2, nextAt: null });
  });

  it("1 つも書けなければ、次の時間帯の始まりを返す", () => {
    assert.deepEqual(d1Take(1_000, 1_000, [1], T), { take: 0, nextAt: 11 * HOUR_MS });
  });

  it("この時間帯にまだ書いていなければ、上限より大きい先頭の 1 つは書く（止まったままにしない）", () => {
    assert.deepEqual(d1Take(0, 2, [5, 1], T), { take: 1, nextAt: null });
  });

  it("送り待ちが空なら何もしない", () => {
    assert.deepEqual(d1Take(0, 1_000, [], T), { take: 0, nextAt: null });
  });
});

describe("d1DrainEndsAt（Issue #284）", () => {
  it("送り待ちが空なら null", () => {
    assert.equal(
      d1DrainEndsAt({ pending: 0, written: 10, records: 10, limit: 1_000, now: T }),
      null,
    );
  });

  it("この時間帯の残りの枠に収まれば今", () => {
    assert.equal(d1DrainEndsAt({ pending: 500, written: 0, records: 0, limit: 1_000, now: T }), T);
  });

  it("収まらなければ、残りを 1 時間ごとの上限で割り付けた、最後の時間帯の始まり", () => {
    // 1,000 - 400 = 600 行をこの時間帯に。残り 4,400 行は 5 時間ぶん（11〜15 時）
    assert.equal(
      d1DrainEndsAt({ pending: 5_000, written: 400, records: 400, limit: 1_000, now: T }),
      15 * HOUR_MS,
    );
    // ちょうど次の時間帯で書き終える
    assert.equal(
      d1DrainEndsAt({ pending: 1_000, written: 1_000, records: 1_000, limit: 1_000, now: T }),
      11 * HOUR_MS,
    );
  });

  it("1 つの記録の行の数は、この時間帯に書いた行 ÷ 記録（書いていなければ 1）", () => {
    // 1 記録 2 行とみなす: 600 記録 = 1,200 行。残りの枠 500、残り 700 行は 1 時間ぶん
    assert.equal(
      d1DrainEndsAt({ pending: 600, written: 500, records: 250, limit: 1_000, now: T }),
      11 * HOUR_MS,
    );
    // 書いていなければ 1 記録 1 行
    assert.equal(
      d1DrainEndsAt({ pending: 2_500, written: 0, records: 0, limit: 1_000, now: T }),
      12 * HOUR_MS,
    );
  });
});
