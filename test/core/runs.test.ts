import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { beforeRunsMigration } from "../../src/d1/core/runs.ts";

describe("beforeRunsMigration（マイグレーション 0019 の前の D1 か）", () => {
  it("run の列・runs と sessions の表が無いという誤りだけを見分ける", () => {
    assert.equal(
      beforeRunsMigration("D1_ERROR: table otel_events has no column named run: SQLITE_ERROR"),
      true,
    );
    assert.equal(beforeRunsMigration("D1_ERROR: no such table: sessions: SQLITE_ERROR"), true);
    assert.equal(beforeRunsMigration("no such table: main.runs"), true);
    assert.equal(beforeRunsMigration("no such column: run"), true);
    assert.equal(beforeRunsMigration("table x has no column named runner"), false);
    assert.equal(beforeRunsMigration("no such table: sessions_old"), false);
    assert.equal(beforeRunsMigration("D1_ERROR: network connection lost"), false);
  });
});
