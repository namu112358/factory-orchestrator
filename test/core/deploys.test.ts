/**
 * 配布の前後の比べ方（src/console/core/deploys.ts）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  type Deploy,
  deployDays,
  nextDayAt,
  type PullPoint,
  rateChance,
  type RunPoint,
  shiftOf,
} from "../../src/console/core/deploys.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** 日本時間の 2031-01-10 12:00 */
const AT = Date.UTC(2031, 0, 10, 3);

const deploy = (at: number, version = "v", guides = "g"): Deploy => ({
  at,
  version,
  sha: `sha-${version}`,
  guides,
});
const run = (at: number, over: Partial<RunPoint> = {}): RunPoint => ({
  at,
  stopped: false,
  minutes: null,
  cost: null,
  ...over,
});
const many = <T>(count: number, make: (i: number) => T): T[] =>
  Array.from({ length: count }, (_, i) => make(i));
const near = (actual: number, expected: number): void =>
  assert.ok(Math.abs(actual - expected) < 0.0005, `${actual} が ${expected} に近くない`);

const only = (records: { runs?: RunPoint[]; pulls?: PullPoint[] }, deploys = [deploy(AT)]) => {
  const [day, ...rest] = deployDays(deploys, { runs: [], pulls: [], ...records }, 0);
  assert.deepEqual(rest, []);
  assert.ok(day);
  return Object.fromEntries(day.comparisons.map((c) => [c.measure, c]));
};

describe("たまたまの差かどうか", () => {
  it("割合は、フィッシャーの正確確率検定の表の値と合う", () => {
    near(rateChance({ hit: 3, total: 4 }, { hit: 1, total: 4 }), 0.4857);
    near(rateChance({ hit: 1, total: 10 }, { hit: 8, total: 10 }), 0.0055);
    near(rateChance({ hit: 0, total: 8 }, { hit: 0, total: 8 }), 1);
  });

  it("大きさは、マン・ホイットニーの U 検定（正規近似）の値と合い、向きが分かる", () => {
    const up = shiftOf([1, 2, 3, 4, 5], [6, 7, 8, 9, 10]);
    near(up.chance, 0.009);
    assert.equal(up.rise, 25);
    assert.equal(shiftOf([6, 7], [1, 2]).rise, -4);
    assert.deepEqual(shiftOf([3, 3], [3, 3]), { chance: 1, rise: 0 });
    assert.equal(shiftOf([], []).chance, 1);
  });
});

describe("前後の比べ", () => {
  const stops = (before: number, after: number, of = 10) => [
    ...many(of, (i) => run(AT - HOUR * (i + 1), { stopped: i < before })),
    ...many(of, (i) => run(AT + HOUR * i, { stopped: i < after })),
  ];

  it("はっきり変わったときだけ、増えた・減ったと言う", () => {
    assert.equal(only({ runs: stops(0, 9) })["stopped"]?.verdict, "up");
    assert.equal(only({ runs: stops(9, 0) })["stopped"]?.verdict, "down");
    assert.equal(only({ runs: stops(1, 4) })["stopped"]?.verdict, "same");
    assert.equal(only({ runs: stops(0, 7, 7) })["stopped"]?.verdict, "few");
  });

  it("所要時間と費用は、記録のある回の真ん中の値で比べる", () => {
    const runs = [
      ...many(9, (i) => run(AT - HOUR * (i + 1), { minutes: 50 + i, cost: 1 })),
      ...many(10, (i) => run(AT + HOUR * i, { minutes: 10 + i })),
    ];
    const { minutes, cost } = only({ runs });
    assert.deepEqual(minutes, {
      measure: "minutes",
      before: { value: 54, total: 9 },
      after: { value: 14.5, total: 10 },
      verdict: "down",
    });
    assert.deepEqual(cost?.after, { value: null, total: 0 });
    assert.equal(cost?.verdict, "few");
  });

  it("7 日より離れた回と、その日の配布の間の回は入れない", () => {
    const deploys = [deploy(AT), deploy(AT + 2 * HOUR)];
    const runs = [
      AT - 7 * DAY - 1,
      AT - 7 * DAY,
      AT + HOUR,
      AT + 2 * HOUR,
      AT + 2 * HOUR + 7 * DAY,
    ].map((at) => run(at));
    const { stopped } = only({ runs }, deploys);
    assert.deepEqual(stopped?.before, { hit: 0, total: 1 });
    assert.deepEqual(stopped?.after, { hit: 0, total: 1 });
  });

  it("結果がまだ増えうる PR があれば、差を言わない", () => {
    const pulls = (settled: boolean): PullPoint[] => [
      ...many(10, (i) => ({ at: AT - HOUR * (i + 1), troubled: true, settled: true })),
      ...many(10, (i) => ({ at: AT + HOUR * i, troubled: false, settled })),
    ];
    assert.equal(only({ pulls: pulls(false) })["troubled"]?.verdict, "open");
    assert.equal(only({ pulls: pulls(true) })["troubled"]?.verdict, "down");
  });
});

describe("日ごとのまとめ", () => {
  const empty = { runs: [], pulls: [] };

  it("日本時間の日でまとめ、新しい日から返す。ほかの日の配布を数える", () => {
    const midnight = Date.UTC(2031, 0, 10, 15);
    assert.equal(nextDayAt(AT), midnight);
    const days = deployDays(
      [deploy(midnight, "c"), deploy(AT, "a"), deploy(midnight - 1, "b")],
      empty,
      0,
    );
    assert.deepEqual(
      days.map(({ from, to, deploys, before_sha, others }) => [
        from,
        to,
        deploys.length,
        before_sha,
        others,
      ]),
      [
        [midnight, midnight, 1, "sha-b", 2],
        [AT, midnight - 1, 2, null, 1],
      ],
    );
  });

  it("手順書が変わった配布と、前の版に戻した配布に印を付ける。古い配布は起点にだけ使う", () => {
    const days = deployDays(
      [
        deploy(AT - 40 * DAY, "a", "1"),
        deploy(AT, "b", "2"),
        deploy(AT + DAY, "c", "2"),
        deploy(AT + 2 * DAY, "b", "2"),
      ],
      empty,
      AT - DAY,
    );
    assert.deepEqual(
      days.map((day) => [day.before_sha, day.guides_changed, day.returned]),
      [
        ["sha-c", false, true],
        ["sha-b", false, false],
        ["sha-a", true, false],
      ],
    );
  });
});
