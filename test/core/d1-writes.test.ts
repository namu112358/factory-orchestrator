import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  beforeD1RowidsMigration,
  countsByRowid,
  dailyWrites,
  DEFAULT_D1_DAILY_WRITE_LIMIT,
  keepGithubEvent,
  keepOtelEvent,
  parseD1WriteLimit,
  parseRowids,
  pickBaseline,
  ROWID_UNCOUNTED_TABLES,
  utcDayStart,
} from "../../src/d1/core/d1-writes.ts";

describe("keepOtelEvent（Issue #271）", () => {
  it("断っていない許可の判定だけを書かない", () => {
    const e = (name: string, decision: string | null = null) => ({
      name: `claude_code.${name}`,
      decision,
    });
    assert.equal(keepOtelEvent(e("tool_decision", "accept")), false);
    assert.equal(keepOtelEvent(e("tool_decision", null)), false);
    assert.equal(keepOtelEvent(e("tool_decision", "reject")), true);
    // 道具の結果の decision_type が accept でも、道具の数と失敗に使うので書く
    assert.equal(keepOtelEvent(e("tool_result", "accept")), true);
    for (const name of [
      "api_request",
      "api_error",
      "api_refusal",
      "user_prompt",
      "something_new",
    ]) {
      assert.equal(keepOtelEvent(e(name)), true, name);
    }
    assert.equal(keepOtelEvent({ name: "(unknown)", decision: null }), true);
  });

  it("フックを動かし始めた・終えた印（hook_execution_start・hook_execution_complete）は書かない", () => {
    for (const name of ["hook_execution_start", "hook_execution_complete"]) {
      assert.equal(keepOtelEvent({ name: `claude_code.${name}`, decision: null }), false, name);
    }
    // 似た名前の知らない種類は書く
    assert.equal(keepOtelEvent({ name: "claude_code.hook_execution", decision: null }), true);
  });
});

describe("keepGithubEvent（Issue #271）", () => {
  it("番の出来事・事実・Issue の出来事・捨てた理由のどれかがあれば書く", () => {
    const none = { turn: false, fact: false, task: false, ignored: false };
    assert.equal(keepGithubEvent(none), false);
    for (const key of ["turn", "fact", "task", "ignored"] as const) {
      assert.equal(keepGithubEvent({ ...none, [key]: true }), true, key);
    }
  });
});

describe("parseD1WriteLimit", () => {
  it("1 以上の整数だけを読み、ほかは既定の 10 万行", () => {
    assert.equal(parseD1WriteLimit("5000000"), 5_000_000);
    assert.equal(parseD1WriteLimit(" 200 "), 200);
    for (const raw of [undefined, "", "0", "-1", "1.5", "abc", "01", "12345678901"]) {
      assert.equal(parseD1WriteLimit(raw), DEFAULT_D1_DAILY_WRITE_LIMIT, String(raw));
    }
  });
});

describe("utcDayStart", () => {
  it("UTC の 0 時に切り捨てる", () => {
    assert.equal(utcDayStart(Date.UTC(2026, 11, 16, 23, 59, 59, 999)), Date.UTC(2026, 11, 16));
    assert.equal(utcDayStart(Date.UTC(2026, 11, 17)), Date.UTC(2026, 11, 17));
  });
});

describe("pickBaseline", () => {
  const day = Date.UTC(2026, 11, 16);
  const s = (hours: number) => ({ at: day + hours * 3_600_000 });

  it("0 時以前の最後の目印を選び、無ければ今日の最初の目印", () => {
    assert.deepEqual(pickBaseline([s(-2), s(-1), s(3)], day), s(-1));
    assert.deepEqual(pickBaseline([s(0), s(-1)], day), s(0), "ちょうど 0 時は今日の分を全部含む");
    assert.deepEqual(pickBaseline([s(5), s(2)], day), s(2));
    assert.equal(pickBaseline([], day), null);
  });
});

describe("dailyWrites", () => {
  it("rowid の差を入れた行とし、索引の数を掛けて足す。多い順に並べ、割合を出す", () => {
    const got = dailyWrites(
      { at: 10, rowids: { otel_events: 1000, github_events: 50, runs: 7 } },
      { otel_events: 1600, github_events: 80, runs: 7, plan_shadow: 20 },
      { otel_events: 2, github_events: 1, plan_shadow: 2 },
      10_000,
    );
    assert.deepEqual(got, {
      since: 10,
      rows: 600 + 30 + 20,
      writes: 1800 + 60 + 60,
      limit: 10_000,
      ratio: 0.192,
      tables: [
        { table: "otel_events", rows: 600, indexes: 2, writes: 1800 },
        // 同じ数なら表の名前の順
        { table: "github_events", rows: 30, indexes: 1, writes: 60 },
        // 目印に無い表は、今の rowid をそのまま入れた行とみなす
        { table: "plan_shadow", rows: 20, indexes: 2, writes: 60 },
      ],
      uncounted: [],
    });
  });

  it("rowid が GitHub の ID になる表（check_results・reviews）は、大きい ID の行が入っても数えず、uncounted に出す", () => {
    // id INTEGER PRIMARY KEY に GitHub の ID（10^10 くらい）を入れると、rowid の差が数百万になる（migrations/0016）
    const got = dailyWrites(
      { at: 10, rowids: { otel_events: 1000, check_results: 0, reviews: 21_000_000_000 } },
      { otel_events: 1010, check_results: 42_123_456_789, reviews: 21_000_123_456 },
      { otel_events: 2, check_results: 3, reviews: 2 },
      100_000,
    );
    assert.deepEqual(got.tables, [{ table: "otel_events", rows: 10, indexes: 2, writes: 30 }]);
    assert.equal(got.rows, 10);
    assert.equal(got.writes, 30);
    assert.equal(got.ratio, 0.0003);
    assert.deepEqual(got.uncounted, ["check_results", "reviews"]);
    assert.deepEqual(ROWID_UNCOUNTED_TABLES, ["check_results", "check_totaled", "reviews"]);
    assert.equal(countsByRowid("check_results"), false);
    assert.equal(countsByRowid("session_signals"), true, "AUTOINCREMENT の表は数える");
  });

  it("作り直して rowid が減った表は 0。目印が無ければ ratio は null", () => {
    const shrunk = dailyWrites({ at: 1, rowids: { runs: 100 } }, { runs: 5 }, { runs: 2 }, 100);
    assert.equal(shrunk.writes, 0);
    assert.deepEqual(shrunk.tables, []);
    assert.equal(shrunk.ratio, 0);
    assert.deepEqual(dailyWrites(null, { runs: 5 }, {}, 100), {
      since: null,
      rows: 0,
      writes: 0,
      limit: 100,
      ratio: null,
      tables: [],
      uncounted: [],
    });
  });
});

describe("parseRowids", () => {
  it("表の名前 → 0 以上の整数の JSON だけを読む", () => {
    assert.deepEqual(parseRowids('{"runs":3,"otel_events":0}'), { runs: 3, otel_events: 0 });
    for (const text of [null, "", "{", "[]", "1", '{"runs":-1}', '{"runs":1.5}', '{"runs":"3"}']) {
      assert.equal(parseRowids(text), null, String(text));
    }
  });
});

describe("beforeD1RowidsMigration", () => {
  it("reconcile_runs に d1_rowids の列が無いときの誤りだけを見分ける", () => {
    assert.equal(
      beforeD1RowidsMigration(
        "D1_ERROR: table reconcile_runs has no column named d1_rowids: SQLITE_ERROR",
      ),
      true,
    );
    assert.equal(beforeD1RowidsMigration("no such column: d1_rowids"), true);
    assert.equal(
      beforeD1RowidsMigration("table reconcile_runs has no column named repository"),
      false,
    );
    assert.equal(beforeD1RowidsMigration("no such column: d1_rowids_x"), false);
    assert.equal(beforeD1RowidsMigration("D1_ERROR: network connection lost"), false);
  });
});
