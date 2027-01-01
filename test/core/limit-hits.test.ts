/**
 * 書き込みの上限に当たった日の記録を、控えに入れる形にする（src/d1/core/limit-hits.ts）。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { type LimitDay, limitHitsOf } from "../../src/d1/core/limit-hits.ts";
import { parseSnapshot } from "../../src/flow/core/issue-snapshot.ts";

const DAY = "2026-12-16";
const day = (over: Partial<LimitDay>): LimitDay => ({
  day: DAY,
  over_limit: 0,
  throttled: 0,
  over_limit_at: null,
  throttled_at: null,
  paced_at: null,
  ...over,
});

describe("上限に当たった日の記録", () => {
  it("上限ごとに、いつ・何を絞ったか・捨てた数を出し、当たっていない上限は出さない", () => {
    const hits = limitHitsOf([
      day({ over_limit: 3, throttled: 7, over_limit_at: 20, throttled_at: 10, paced_at: 30 }),
      day({ day: "2026-12-15" }),
    ]);
    const throttle = { effect: "dropped", targets: ["fine-records", "sql-usage"], dropped: 7 };
    assert.deepEqual(hits, [
      { day: DAY, limit: "throttle", at: 10, ...throttle },
      {
        day: DAY,
        limit: "outbox",
        at: 20,
        effect: "dropped",
        targets: ["fine-records"],
        dropped: 3,
      },
      { day: DAY, limit: "pace", at: 30, effect: "delayed", targets: ["d1-writes"], dropped: 0 },
    ]);
  });

  it("当たったが何も捨てていない日も、時刻を残す前の捨てた数だけの日も出す", () => {
    const hits = limitHitsOf([
      day({ throttled_at: 10 }),
      day({ day: "2026-12-15", over_limit: 2 }),
    ]);
    assert.deepEqual(
      hits.map(({ day: on, limit, at, dropped }) => ({ on, limit, at, dropped })),
      [
        { on: DAY, limit: "throttle", at: 10, dropped: 0 },
        { on: "2026-12-15", limit: "outbox", at: null, dropped: 2 },
      ],
    );
  });
});

describe("控えの limitHits", () => {
  const read = (over: object) =>
    parseSnapshot(JSON.stringify({ autoRefine: true, issues: [], ...over }));

  it("書いた形のまま読め、前の版の控え（欄が無い）と知らない形は null で、控えの全部は捨てない", () => {
    const limitHits = limitHitsOf([day({ over_limit_at: 5, throttled_at: 4, paced_at: 6 })]);
    assert.deepEqual(read({ limitHits })?.limitHits, limitHits);
    assert.equal(read({})?.limitHits, null);
    const unknown = read({ limitHits: [{ limit: "new-kind" }] });
    assert.deepEqual(unknown?.issues, []);
    assert.equal(unknown?.limitHits, null);
  });
});
