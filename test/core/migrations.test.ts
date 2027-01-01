/**
 * マイグレーションの番号の形と重なりの検査（support/migrations.ts）
 */
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { byCodeUnit } from "../../src/flow/core/order.ts";
import {
  APPLIED_OVERLAPS,
  isAllowedMigrationName,
  LAST_SEQUENTIAL,
  migrationNumber,
  migrationOverlaps,
} from "./support/migrations.ts";

const migrationsDir = fileURLToPath(new URL("../../migrations/", import.meta.url));

describe("migrations/ の実際の一覧", () => {
  it("番号が重なっていない（当て済みの例外を除く）", () => {
    const files = readdirSync(migrationsDir);
    assert.deepEqual(migrationOverlaps(files), []);
  });

  it("どのファイルも、今ある 4 桁の番号か、作成時刻の 14 桁で始まる .sql", () => {
    const rejected = readdirSync(migrationsDir).filter((file) => !isAllowedMigrationName(file));
    assert.deepEqual(
      rejected,
      [],
      "名前の先頭は `date -u +%Y%m%d%H%M%S` の 14 桁にする（docs/runbooks/setup.md の「マイグレーションを足すときの番号の取り方」）",
    );
  });

  it("許す 4 桁の最後は、実際にある最後の 4 桁と同じ（次の番号を空けておかない）", () => {
    const sequential = readdirSync(migrationsDir)
      .map((file) => migrationNumber(file) ?? "")
      .filter((number) => number.length === 4)
      .sort(byCodeUnit);
    assert.equal(sequential.at(-1), LAST_SEQUENTIAL);
  });
});

describe("migrationNumber", () => {
  it("先頭の数を、桁数によらず全部返す", () => {
    assert.equal(migrationNumber("0029_rest_notice.sql"), "0029");
    assert.equal(migrationNumber("20270101084500_x.sql"), "20270101084500");
  });

  it("番号で始まる .sql でなければ null", () => {
    assert.equal(migrationNumber("README.md"), null);
    assert.equal(migrationNumber("0030_x.txt"), null);
    assert.equal(migrationNumber("0030x.sql"), null);
  });
});

describe("isAllowedMigrationName", () => {
  it("今ある 4 桁と、実在する日時の 14 桁を許す", () => {
    for (const file of [
      "0001_a.sql",
      `${LAST_SEQUENTIAL}_last.sql`,
      "20270101084500_a.sql",
      "20280229235959_leap.sql",
    ]) {
      assert.equal(isAllowedMigrationName(file), true, file);
    }
  });

  it("最後より後の 4 桁は落とす", () => {
    const next = String(Number(LAST_SEQUENTIAL) + 1).padStart(4, "0");
    for (const number of [next, "9999"]) {
      assert.equal(isAllowedMigrationName(`${number}_a.sql`), false, number);
    }
  });

  it("実在しない日時の 14 桁は落とす", () => {
    for (const number of [
      "20271301000000",
      "20270001000000",
      "20270230000000",
      "20270229000000",
      "20270101240000",
      "20270101006000",
      "20270101000060",
      "99999999999999",
    ]) {
      assert.equal(isAllowedMigrationName(`${number}_a.sql`), false, number);
    }
  });

  it("ほかの桁数・番号で始まらない名前は落とす", () => {
    for (const file of [
      "029_a.sql",
      "00029_a.sql",
      "20270101_a.sql",
      "202701010845_a.sql",
      "2027010108450_a.sql",
      "202701010845000_a.sql",
      "a.sql",
      "README.md",
    ]) {
      assert.equal(isAllowedMigrationName(file), false, file);
    }
  });

  it("配りが拾えない字（`.`・空白・ASCII でない字）を含む名前は落とす", () => {
    for (const file of [
      "20270101084500_a.b.sql",
      "20270101084500_a b.sql",
      "20270101084500_表を足す.sql",
      "20270101084500_é.sql",
      "0001_a.b.sql",
    ]) {
      assert.equal(isAllowedMigrationName(file), false, file);
    }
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

  it("14 桁どうしの重なりも落ちる。1 秒でも違えば落ちない", () => {
    const files = [...base, "20270101084500_a.sql", "20270101084501_c.sql"];
    assert.deepEqual(migrationOverlaps(files), []);
    assert.deepEqual(migrationOverlaps([...files, "20270101084500_b.sql"]), [
      { number: "20270101084500", files: ["20270101084500_a.sql", "20270101084500_b.sql"] },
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
