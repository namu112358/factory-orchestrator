import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { type AlarmInput, nextAlarmAt } from "../../src/director/core/alarm.ts";

const NOW = 1_000_000;
const RETRY = 60_000;
const DRAIN = 1_000;

/** 何も無い姿（アラームを外す） */
const idle: AlarmInput = {
  now: NOW,
  failed: false,
  retryMs: RETRY,
  drainMs: DRAIN,
  nextDue: null,
  remind: null,
  pacedUntil: null,
  pending: false,
  unsent: () => false,
  draining: false,
  catchUp: false,
  checkRetry: null,
};

const at = (over: Partial<AlarmInput>) => nextAlarmAt({ ...idle, ...over });

describe("nextAlarmAt", () => {
  it("期限も残った記録も無ければ外す", () => {
    assert.equal(at({}), null);
  });

  it("8 つのうち、いちばん近い時刻を取る", () => {
    const cases: [string, Partial<AlarmInput>, number][] = [
      ["見直しの待ち", { nextDue: NOW + 5_000 }, NOW + 5_000],
      ["再通知", { remind: NOW + 7_000 }, NOW + 7_000],
      ["見直しと再通知の早い方", { nextDue: NOW + 9_000, remind: NOW + 7_000 }, NOW + 7_000],
      ["書く行の上限で止めた送り待ち", { pending: true, pacedUntil: NOW + 30_000 }, NOW + 30_000],
      ["送り待ち（止めていない）は RETRY 後", { pending: true }, NOW + RETRY],
      [
        "送り待ちは RETRY 後より遅くしない",
        { pending: true, nextDue: NOW + 10 * RETRY },
        NOW + RETRY,
      ],
      ["送っていない知らせは RETRY 後", { unsent: () => true }, NOW + RETRY],
      ["上限で止めた flush は DRAIN 後", { draining: true }, NOW + DRAIN],
      ["DRAIN 後より遅い期限は詰める", { draining: true, nextDue: NOW + 5_000 }, NOW + DRAIN],
      ["DRAIN 後より早い期限はそのまま", { draining: true, nextDue: NOW + 500 }, NOW + 500],
      ["チェックの判定の積み直し", { checkRetry: NOW + 6_000 }, NOW + 6_000],
      ["積み直しより早い見直し", { checkRetry: NOW + 6_000, nextDue: NOW + 5_000 }, NOW + 5_000],
      ["積み直しより遅い見直し", { checkRetry: NOW + 6_000, nextDue: NOW + 9_000 }, NOW + 6_000],
      ["追いつきの印はすぐ", { catchUp: true, nextDue: NOW + 5_000 }, NOW],
    ];
    for (const [name, over, want] of cases) assert.equal(at(over), want, name);
  });

  it("過ぎた止めの時刻は使わず、送り待ちを RETRY 後に書き直す", () => {
    assert.equal(at({ pending: true, pacedUntil: NOW }), NOW + RETRY);
  });

  it("止めの時刻は、送り待ちが無ければ使わない", () => {
    assert.equal(at({ pacedUntil: NOW + 30_000 }), null);
  });

  it("止めた送り待ちと送っていない知らせが同時にあれば、止めの時刻と RETRY 後の早い方", () => {
    const both = (pacedUntil: number) => at({ pending: true, pacedUntil, unsent: () => true });
    assert.equal(both(NOW + 10 * RETRY), NOW + RETRY);
    assert.equal(both(NOW + 30_000), NOW + 30_000);
  });

  it("失敗の後は RETRY 後。見直しの待ち・再通知・追いつきの印で早めない", () => {
    assert.equal(
      at({ failed: true, nextDue: NOW + 10, remind: NOW + 20, catchUp: true }),
      NOW + RETRY,
    );
  });

  it("見直しが失敗した後も、チェックの判定の積み直しを待たせない", () => {
    assert.equal(at({ failed: true, checkRetry: NOW + 20 }), NOW + 20);
    assert.equal(at({ failed: true, checkRetry: NOW + 2 * RETRY }), NOW + RETRY);
  });

  it("失敗の後も、上限で止めた flush の続きは DRAIN 後", () => {
    assert.equal(at({ failed: true, draining: true }), NOW + DRAIN);
  });

  it("止めていない送り待ちがあれば、送っていない知らせを読まない", () => {
    let read = false;
    at({
      pending: true,
      unsent: () => {
        read = true;
        return true;
      },
    });
    assert.equal(read, false);
  });
});
