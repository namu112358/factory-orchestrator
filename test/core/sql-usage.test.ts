/**
 * 1 日の読み書きの行の数え（src/d1/core/sql-usage.ts）と、毎時のまとめの 1 行（src/slack/core/slack.ts の sqlUsageLine）。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DIRECTOR_OPS,
  DIRECTOR_USAGE_DEFAULTS,
  directorOpOf,
  opsView,
  overThreshold,
  parseUsageLimits,
  usageAlerts,
  usageDay,
  usageRatio,
  usageView,
} from "../../src/d1/core/sql-usage.ts";
import { digest, digestText, isSlackNotice, sqlUsageLine } from "../../src/slack/core/slack.ts";

const REPO = "owner/repo";
const T = Date.UTC(2026, 11, 16, 9);
const NAMES = {
  rowsReadLimit: "DIRECTOR_ROWS_READ_LIMIT",
  rowsWrittenLimit: "DIRECTOR_ROWS_WRITTEN_LIMIT",
  alertRatio: "DIRECTOR_ROWS_ALERT_RATIO",
};

describe("日付のキー", () => {
  it("UTC の日付で、日の境（23:59:59.999Z と 00:00:00.000Z）で替わる", () => {
    assert.equal(usageDay(Date.UTC(2026, 11, 16, 23, 59, 59, 999)), "2026-12-16");
    assert.equal(usageDay(Date.UTC(2026, 11, 17, 0, 0, 0, 0)), "2026-12-17");
    assert.equal(usageDay(Date.UTC(2026, 11, 31, 23, 59, 59, 999)), "2026-12-31");
    assert.equal(usageDay(Date.UTC(2027, 0, 1)), "2027-01-01");
  });

  it("日が替われば別のキーなので、新しい日の数えは 0 から始まる", () => {
    // 日付のキーごとに足し込む（オーケストレーターの sql_usage_ops と同じ形）
    const table = new Map<string, number>();
    const add = (at: number, rows: number) => {
      const day = usageDay(at);
      table.set(day, (table.get(day) ?? 0) + rows);
    };
    add(Date.UTC(2026, 11, 16, 12), 500);
    add(Date.UTC(2026, 11, 16, 23, 59, 59, 999), 30);
    assert.equal(table.get(usageDay(Date.UTC(2026, 11, 17))), undefined, "新しい日の行はまだ無い");
    add(Date.UTC(2026, 11, 17, 0, 0, 0, 0), 7);
    assert.deepEqual(Object.fromEntries(table), { "2026-12-16": 530, "2026-12-17": 7 });
  });
});

describe("割合としきい値", () => {
  it("割合は行の数 ÷ 上限。上限が無い・0・負・数でなければ null", () => {
    assert.equal(usageRatio(80_000, 100_000), 0.8);
    assert.equal(usageRatio(0, 100_000), 0);
    assert.equal(usageRatio(150, 100), 1.5, "上限を超えれば 1 を超える");
    assert.equal(usageRatio(10, 0), null);
    assert.equal(usageRatio(10, -1), null);
    assert.equal(usageRatio(10, null), null);
    assert.equal(usageRatio(10, undefined), null);
    assert.equal(usageRatio(10, Number.NaN), null);
  });

  it("ちょうどしきい値は超えていない。少しでも上なら超えた。割合が null・0 なら超えていない", () => {
    assert.equal(overThreshold(0.8, 0.8), false);
    assert.equal(overThreshold(0.80001, 0.8), true);
    assert.equal(overThreshold(0.79999, 0.8), false);
    assert.equal(overThreshold(null, 0.8), false);
    assert.equal(overThreshold(0, 0.8), false);
    assert.equal(overThreshold(0.1, 0), true, "しきい値 0 なら 1 行でも使えば超える");
  });

  it("超えた側だけを、読み・書きの順に返す", () => {
    const view = usageView("2026-12-16", 450_000_000, 850_000, DIRECTOR_USAGE_DEFAULTS);
    assert.deepEqual(usageAlerts(view, 0.8), [
      { kind: "read", rows: 450_000_000, limit: 500_000_000, ratio: 0.9 },
      { kind: "written", rows: 850_000, limit: 1_000_000, ratio: 0.85 },
    ]);
    assert.deepEqual(
      usageAlerts(view, 0.88).map((a) => a.kind),
      ["read"],
    );
    assert.deepEqual(usageAlerts(view, 0.9), [], "ちょうどしきい値は超えていない");
    const noLimit = usageView("2026-12-16", 10, 10, { readLimit: 0, writtenLimit: 0 });
    assert.equal(noLimit.readRatio, null);
    assert.deepEqual(usageAlerts(noLimit, 0), [], "上限が無ければ超えない");
  });
});

describe("上限・しきい値の設定", () => {
  const none = { rowsReadLimit: undefined, rowsWrittenLimit: undefined, alertRatio: undefined };

  it("無ければ既定（読み 5 億行・書き 100 万行と 0.8）", () => {
    assert.deepEqual(parseUsageLimits(none, DIRECTOR_USAGE_DEFAULTS, NAMES), {
      limits: { readLimit: 500_000_000, writtenLimit: 1_000_000, alertRatio: 0.8 },
      problems: [],
    });
  });

  it("正の数なら使う。数でない・0 以下は既定にして、名前を出す", () => {
    const { limits, problems } = parseUsageLimits(
      { rowsReadLimit: "abc", rowsWrittenLimit: " 2000 ", alertRatio: "0" },
      DIRECTOR_USAGE_DEFAULTS,
      NAMES,
    );
    assert.deepEqual(limits, { readLimit: 500_000_000, writtenLimit: 2000, alertRatio: 0.8 });
    assert.deepEqual(problems, [
      "DIRECTOR_ROWS_READ_LIMIT が正の数ではありません",
      "DIRECTOR_ROWS_ALERT_RATIO が正の数ではありません",
    ]);
  });

  it("上限を変えると割合が変わる", () => {
    const base = parseUsageLimits(none, DIRECTOR_USAGE_DEFAULTS, NAMES).limits;
    const changed = parseUsageLimits(
      { ...none, rowsWrittenLimit: "500000" },
      DIRECTOR_USAGE_DEFAULTS,
      NAMES,
    ).limits;
    assert.equal(usageView("d", 0, 400_000, base).writtenRatio, 0.4);
    assert.equal(usageView("d", 0, 400_000, changed).writtenRatio, 0.8);
  });
});

describe("毎時のまとめの 1 行", () => {
  const usage = (rowsRead: number, rowsWritten: number, alertRatio = 0.8) => ({
    ...usageView("2026-12-16", rowsRead, rowsWritten, DIRECTOR_USAGE_DEFAULTS),
    alertRatio,
  });
  const human = () =>
    digest(
      [{ issue: 12, reason: "help", since: T - 3_600_000 }],
      [{ issue: 12, title: "直す", people: ["alice"], open: true }],
    );

  it("しきい値を超えたときだけ 1 行（3 桁ごとの区切り・切り捨ての百分率）", () => {
    assert.equal(
      sqlUsageLine(usage(10, 850_000)),
      "オーケストレーターの SQLite: 今日の書きの行が上限の 85%（850,000 / 1,000,000）",
    );
    assert.equal(
      sqlUsageLine(usage(460_000_000, 850_000)),
      "オーケストレーターの SQLite: 今日の読みの行が上限の 92%（460,000,000 / 500,000,000）・書きの行が上限の 85%（850,000 / 1,000,000）",
    );
    assert.equal(sqlUsageLine(usage(10, 800_000)), null, "ちょうどしきい値は出さない");
    assert.equal(sqlUsageLine(usage(0, 0)), null);
  });

  it("まとめの文面に、超えたときだけ 1 行足す（待ちの列の行の後・人の番の見出しの前）", () => {
    const plain = digestText(human(), new Map(), REPO, T);
    const text = (rowsWritten: number) =>
      digestText({ ...human(), sqlUsage: usage(10, rowsWritten) }, new Map(), REPO, T);
    assert.equal(text(500_000), plain, "超えていなければ文面は同じ");
    assert.equal(text(800_000), plain, "ちょうどしきい値でも同じ");
    const over = text(900_000);
    const lines = over.split("\n");
    assert.equal(
      lines[0],
      "オーケストレーターの SQLite: 今日の書きの行が上限の 90%（900,000 / 1,000,000）",
    );
    assert.deepEqual(lines.slice(1), ["", ...plain.split("\n")], "ほかの行は同じ");
  });

  it("読み書きの行のあるまとめも、無いまとめも、キューの中身として読める。形の合わない行は読まない", () => {
    const notice = { kind: "digest", id: "digest-1", at: T, ...human() };
    assert.ok(isSlackNotice(notice));
    assert.ok(isSlackNotice({ ...notice, sqlUsage: usage(10, 90_000) }));
    assert.ok(!isSlackNotice({ ...notice, sqlUsage: { day: "2026-12-16" } }));
    assert.ok(!isSlackNotice({ ...notice, sqlUsage: { ...usage(10, 90_000), rowsRead: -1 } }));
  });
});

describe("動きの分け方（Issue #309）", () => {
  it("オーケストレーターの合図の名前を動きに分け、知らない名前（中から呼ぶメソッド）は null", () => {
    assert.equal(directorOpOf("receive"), "signal");
    assert.equal(directorOpOf("defer"), "signal");
    assert.equal(directorOpOf("draftCheck"), "signal");
    assert.equal(directorOpOf("openCheckWindow"), "signal");
    assert.equal(directorOpOf("closeCheckWindow"), "signal");
    assert.equal(directorOpOf("planSweep"), "review");
    assert.equal(directorOpOf("restateStopped"), "review");
    assert.equal(directorOpOf("alarm"), "alarm");
    for (const name of [
      "planSnapshot",
      "d1Status",
      "firePorts",
      "fireLimits",
      "sqlUsage",
      "limitHits",
    ]) {
      assert.equal(directorOpOf(name), "state", name);
    }
    assert.equal(directorOpOf("afkPeople"), "state");
    assert.equal(directorOpOf("beginFire"), "fire");
    assert.equal(directorOpOf("endLabel"), "label");
    assert.equal(directorOpOf("claim"), "routine");
    assert.equal(directorOpOf("checkDone"), "routine");
    assert.equal(directorOpOf("queueStats"), "digest");
    assert.equal(directorOpOf("axiomCount"), "axiom");
    assert.equal(directorOpOf("axiomCounts"), "axiom");
    assert.equal(directorOpOf("reviewerPermission"), "other");
    assert.equal(directorOpOf("flushSafely"), null);
    assert.equal(directorOpOf("toString"), null, "Object の prototype の名前は知らない名前");
    assert.equal(directorOpOf(""), null);
  });

  it("動きの名前は、決めた一覧の中にある", () => {
    for (const name of ["receive", "planSweep", "alarm", "d1Status", "claim", "queueStats"]) {
      assert.ok(DIRECTOR_OPS.includes(directorOpOf(name)!), name);
    }
    for (const op of ["review", "outbox", "meter", "schema", "other"] as const) {
      assert.ok(DIRECTOR_OPS.includes(op), op);
    }
  });

  it("動きごとに足し、0 の動きを除き、読みの多い順（同じなら書きの多い順・名前の順）に並べる", () => {
    const view = opsView([
      { op: "state", rowsRead: 30, rowsWritten: 0 },
      { op: "signal", rowsRead: 10, rowsWritten: 5 },
      { op: "state", rowsRead: 20, rowsWritten: 0 },
      { op: "meter", rowsRead: 0, rowsWritten: 5 },
      { op: "other", rowsRead: 0, rowsWritten: 0 },
      { op: "alarm", rowsRead: 10, rowsWritten: 5 },
      { op: "fire", rowsRead: 10, rowsWritten: 7 },
    ]);
    assert.deepEqual(Object.keys(view), ["state", "fire", "alarm", "signal", "meter"]);
    assert.deepEqual(view.state, { rowsRead: 50, rowsWritten: 0 });
    assert.deepEqual(opsView([]), {});
  });
});
