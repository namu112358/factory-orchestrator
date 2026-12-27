/**
 * マイグレーションの番号の重なりの判定。
 * 並んで進む 2 つの PR が同じ番号のマイグレーションを作ると、名前の順で当たり、番号で順を読む人が取り違える。
 * 検査は test/core/migrations.test.ts が `migrations/` の実際の一覧を読んで流す。
 * 欠番（番号の飛び）は落とさない。
 */

import { byCodeUnit } from "../../../src/flow/core/order.ts";

/**
 * 本物の D1 に当て済みで、名前を変えられない重なり（ファイル名で持つ）。
 * 番号ではなく名前で挙げるので、同じ番号に 3 つめを足すと落ちる。
 */
export const APPLIED_OVERLAPS: readonly string[] = [
  "0029_fewer_writes.sql",
  "0029_rest_notice.sql",
];

/** files は名前の順 */
export type MigrationOverlap = {
  number: string;
  files: string[];
};

const NUMBERED = /^(\d{4})_.*\.sql$/u;

export function migrationNumber(file: string): string | null {
  return NUMBERED.exec(file)?.[1] ?? null;
}

/**
 * ある番号のファイルが 2 つ以上あり、そのすべてが例外に挙がっているときだけ許す。
 * 例外に無いファイルが 1 つでも混ざれば、その番号のファイルをすべて返す。
 */
export function migrationOverlaps(
  files: readonly string[],
  exceptions: readonly string[] = APPLIED_OVERLAPS,
): MigrationOverlap[] {
  const byNumber = new Map<string, string[]>();
  for (const file of files) {
    const number = migrationNumber(file);
    if (number === null) continue;
    const list = byNumber.get(number) ?? [];
    list.push(file);
    byNumber.set(number, list);
  }
  const allowed = new Set(exceptions);
  const overlaps: MigrationOverlap[] = [];
  for (const [number, list] of byNumber) {
    if (list.length < 2) continue;
    if (list.every((f) => allowed.has(f))) continue;
    overlaps.push({ number, files: [...list].sort(byCodeUnit) });
  }
  return overlaps.sort((a, b) => a.number.localeCompare(b.number));
}
