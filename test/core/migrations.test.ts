/**
 * マイグレーションの番号の重なりの検査（src/d1/core/migrations.ts）
 */
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  APPLIED_OVERLAPS,
  migrationNumber,
  migrationOverlaps,
} from "../../src/d1/core/migrations.ts";

const migrationsDir = fileURLToPath(new URL("../../migrations/", import.meta.url));

describe("migrations/ の実際の一覧", () => {
  it("番号が重なっていない（当て済みの例外を除く）", () => {
    const files = readdirSync(migrationsDir);
    assert.deepEqual(migrationOverlaps(files), []);
  });

  it("どのファイルも 4 桁の番号で始まる .sql", () => {
    for (const file of readdirSync(migrationsDir)) {
      assert.notEqual(migrationNumber(file), null, file);
    }
  });
});

describe("migrationNumber", () => {
  it("先頭の 4 桁を返す", () => {
    assert.equal(migrationNumber("0029_rest_notice.sql"), "0029");
  });

  it("番号で始まる .sql でなければ null", () => {
    assert.equal(migrationNumber("README.md"), null);
    assert.equal(migrationNumber("029_short.sql"), null);
    assert.equal(migrationNumber("0030_x.txt"), null);
  });
});

describe("migrationOverlaps", () => {
  const base = ["0027_fire_rate_limit.sql", "0028_plan_review_durations.sql", ...APPLIED_OVERLAPS];

  it("例外に挙げた 0029 の 2 つだけなら落ちない", () => {
    assert.deepEqual(migrationOverlaps(base), []);
  });

  it("番号の重なった新しいファイルを足すと落ちる", () => {
    const files = [...base, "0028_new_table.sql"];
    assert.deepEqual(migrationOverlaps(files), [
      { number: "0028", files: ["0028_new_table.sql", "0028_plan_review_durations.sql"] },
    ]);
  });

  it("0029 に 3 つめを足すと落ちる", () => {
    const files = [...base, "0029_third.sql"];
    assert.deepEqual(migrationOverlaps(files), [
      {
        number: "0029",
        files: ["0029_fewer_writes.sql", "0029_rest_notice.sql", "0029_third.sql"],
      },
    ]);
  });

  it("例外が無ければ 0029 の 2 つも落ちる", () => {
    assert.deepEqual(migrationOverlaps(base, []), [
      { number: "0029", files: ["0029_fewer_writes.sql", "0029_rest_notice.sql"] },
    ]);
  });

  it("欠番は落とさない", () => {
    assert.deepEqual(migrationOverlaps(["0025_a.sql", "0027_b.sql"]), []);
  });

  it("重なりを番号の順に返す", () => {
    const files = ["0031_a.sql", "0030_a.sql", "0031_b.sql", "0030_b.sql"];
    assert.deepEqual(
      migrationOverlaps(files).map((o) => o.number),
      ["0030", "0031"],
    );
  });
});
