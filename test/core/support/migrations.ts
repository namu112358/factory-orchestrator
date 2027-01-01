/**
 * マイグレーションの番号（名前の先頭の数）の形と、重なりの判定。
 * 並んで進む 2 つの PR が同じ番号のマイグレーションを作ると、名前の順で当たり、番号で順を読む人が取り違える。
 * 付け方は docs/runbooks/setup.md の「マイグレーションを足すときの番号の取り方」。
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

/**
 * 4 桁の最後の番号。これより後は、作成時刻の 14 桁だけを許す。
 * 4 桁の「次の番号」は、並んで進む PR どうしで重なるので、上げて通さない。
 */
export const LAST_SEQUENTIAL = "0089";

const NUMBERED = /^(\d+)_.*\.sql$/u;
/** deploy-worker.yml が拾う形と同じ。合わない名前は、配りの見積もりと承認の一覧から黙って抜ける */
const DEPLOYABLE = /^[0-9]+_[A-Za-z0-9_-]+\.sql$/u;
const TIMESTAMP = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/u;

export function migrationNumber(file: string): string | null {
  return NUMBERED.exec(file)?.[1] ?? null;
}

/** Date は 2 月 30 日を 3 月に繰り上げて読むので、書き戻して同じ字になるかで、実在する日時かを見る */
function isTimestamp(number: string): boolean {
  const iso = number.replace(TIMESTAMP, "$1-$2-$3T$4:$5:$6.000Z");
  const time = Date.parse(iso);
  return !Number.isNaN(time) && new Date(time).toISOString() === iso;
}

/** 配りが拾える名前で、番号が、今ある 4 桁か、実在する日時の 14 桁か */
export function isAllowedMigrationName(file: string): boolean {
  if (!DEPLOYABLE.test(file)) return false;
  const number = migrationNumber(file);
  if (number === null) return false;
  if (number.length === 4) return number <= LAST_SEQUENTIAL;
  return isTimestamp(number);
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
