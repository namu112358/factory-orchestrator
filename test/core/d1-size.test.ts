import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { type D1SizeRow, d1SizeView, parseD1Size } from "../../src/d1/core/d1-size.ts";

it("応答の大きさは、数でない・大きさになり得ない値なら null", () => {
  assert.equal(parseD1Size(4096), 4096);
  for (const value of [undefined, null, "4096", Number.NaN, 0, -1, 1.5]) {
    assert.equal(parseD1Size(value), null, String(value));
  }
});

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const GB = 1_000_000_000;
const NOW = Date.UTC(2027, 0, 15, 8);

const row = (daysAgo: number, size: number): D1SizeRow => ({ size, readAt: NOW - daysAgo * DAY });
const forecast = (rows: D1SizeRow[], now = NOW) => {
  const view = d1SizeView(rows, now);
  return view.kind === "read" ? view.forecast : view.kind;
};

describe("割合と、目立たせるか", () => {
  it("70% を超えたときだけ目立たせる（ちょうど 70% は目立たせない）", () => {
    const high = (size: number) => d1SizeView([row(0, size)], NOW).high;
    assert.equal(high(7 * GB), false);
    assert.equal(high(7 * GB + 1), true);
  });

  it("今の大きさと割合は、いちばん新しい行から出す", () => {
    const view = d1SizeView([row(0, 2.5 * GB), row(1, 8 * GB)], NOW);
    assert.deepEqual(view, {
      limit: 10 * GB,
      high: false,
      kind: "read",
      size: 2.5 * GB,
      ratio: 0.25,
      read_at: NOW,
      forecast: { kind: "short" },
    });
  });
});

describe("満杯になる見込みの日", () => {
  it("最初と最後の差を、読んだ時刻の差で割った増え方で、残りを割る", () => {
    // 途中の行は使わない。1.5 日で 0.3 GB
    const rows = [row(0, 4 * GB), row(1, 9 * GB), row(1.5, 3.7 * GB)];
    assert.deepEqual(forecast(rows), {
      kind: "growing",
      bytes_per_day: 0.2 * GB,
      full_at: NOW + 30 * DAY,
    });
  });

  it("7 日分の行がそろっていても出す", () => {
    const week = [0, 1, 2, 3, 4, 5, 6].map((ago) => row(ago, (8 - ago) * GB));
    assert.deepEqual(forecast(week), {
      kind: "growing",
      bytes_per_day: GB,
      full_at: NOW + 2 * DAY,
    });
  });

  it("使うのは、今日を入れて 7 つの UTC の日付の行だけ", () => {
    const rows = [row(0, 4 * GB), row(3, 2 * GB), row(6, 1 * GB)];
    const within = forecast(rows);
    assert.deepEqual(within, { kind: "growing", bytes_per_day: 0.5 * GB, full_at: NOW + 12 * DAY });
    assert.deepEqual(forecast([...rows, row(7, 3.9 * GB)]), within);
    // 6 日前の 0 時ちょうどは入り、その 1 ミリ秒前は入らない
    const edge = Date.UTC(2027, 0, 9);
    const two = [row(0, 4 * GB), row(1, 3 * GB)];
    const with3rd = (readAt: number) => forecast([...two, { size: GB, readAt }]);
    assert.notDeepEqual(with3rd(edge), { kind: "short" });
    assert.deepEqual(with3rd(edge - 1), { kind: "short" });
  });

  it("行が 3 つに満たなければ、履歴が足りない", () => {
    assert.deepEqual(forecast([row(0, 2 * GB), row(6, GB)]), { kind: "short" });
  });

  it("大きさが変わらない・減ったときは、増えていない", () => {
    assert.deepEqual(forecast([row(0, GB), row(1, 2 * GB), row(2, GB)]), { kind: "flat" });
    assert.deepEqual(forecast([row(0, GB), row(1, GB), row(2, 2 * GB)]), { kind: "flat" });
  });

  it("もう上限を超えていれば、最後に読めた時刻を見込みの日にする（過ぎた日にしない）", () => {
    const rows = [row(0, 11 * GB), row(1, 10 * GB), row(2, 9 * GB)];
    assert.deepEqual(forecast(rows), { kind: "growing", bytes_per_day: GB, full_at: NOW });
  });
});

describe("読めていないとき", () => {
  it("最後に読めてから 2.5 時間を過ぎたら、今の値も見込みの日も出さず、最後の値を分けて出す", () => {
    const rows = [row(0, 3 * GB), row(1, 2 * GB), row(2, GB)];
    assert.equal(d1SizeView(rows, NOW + 2.5 * HOUR).kind, "read");
    assert.deepEqual(d1SizeView(rows, NOW + 2.5 * HOUR + 1), {
      limit: 10 * GB,
      high: false,
      kind: "unread",
      last: { size: 3 * GB, ratio: 0.3, read_at: NOW },
    });
  });

  it("最後の値が 70% を超えていれば、目立たせたままにする", () => {
    assert.equal(d1SizeView([row(0, 7.2 * GB)], NOW + DAY).high, true);
  });

  it("1 度も読めていなければ、最後の値も無い", () => {
    const none = { limit: 10 * GB, high: false, kind: "unread", last: null };
    assert.deepEqual(d1SizeView([], NOW), none);
  });
});
