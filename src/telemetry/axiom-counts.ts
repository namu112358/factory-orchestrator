import type { SqlExec } from "../d1/sql-meter.ts";
import { axiomDelta, type AxiomCounts, ZERO_AXIOM_COUNTS } from "./core/axiom.ts";

export function initAxiomCountsTable(sql: SqlExec): void {
  sql.exec(`
      -- Axiom へ流した数（Issue #320。1 行だけ。docs/runbooks/axiom.md）。列の意味は src/telemetry/core/axiom.ts の AxiomCounts
      -- （列の名前はキューを通していた頃のまま）。D1 に書かず、ここに持つ（D1 の書き込みを増やさない）
      CREATE TABLE IF NOT EXISTS axiom_counts (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enqueued INTEGER NOT NULL DEFAULT 0,
        sent INTEGER NOT NULL DEFAULT 0,
        gave_up INTEGER NOT NULL DEFAULT 0,
        too_large INTEGER NOT NULL DEFAULT 0,
        enqueue_failed INTEGER NOT NULL DEFAULT 0
      );
    `);
}

/** Axiom へ流した数（表 axiom_counts） */
export class AxiomCountStore {
  /** オーケストレーターの数える包み */
  private readonly sql: SqlExec;

  constructor(sql: SqlExec) {
    this.sql = sql;
  }

  /** 足す分が全部 0 なら書かない。負・整数でない値は 0 として扱う（core の axiomDelta） */
  add(delta: Partial<AxiomCounts>): void {
    const d = axiomDelta(delta);
    if (Object.values(d).every((v) => v === 0)) return;
    this.sql.exec(
      `INSERT INTO axiom_counts (id, enqueued, sent, gave_up, too_large, enqueue_failed)
         VALUES (1, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           enqueued = enqueued + excluded.enqueued, sent = sent + excluded.sent,
           gave_up = gave_up + excluded.gave_up, too_large = too_large + excluded.too_large,
           enqueue_failed = enqueue_failed + excluded.enqueue_failed`,
      d.enqueued,
      d.sent,
      d.gaveUp,
      d.tooLarge,
      d.enqueueFailed,
    );
  }

  /** まだ 1 度も足していなければ全部 0 */
  counts(): AxiomCounts {
    const row = this.sql
      .exec<{
        enqueued: number;
        sent: number;
        gave_up: number;
        too_large: number;
        enqueue_failed: number;
      }>("SELECT enqueued, sent, gave_up, too_large, enqueue_failed FROM axiom_counts WHERE id = 1")
      .toArray()[0];
    if (!row) return { ...ZERO_AXIOM_COUNTS };
    return {
      enqueued: row.enqueued,
      sent: row.sent,
      gaveUp: row.gave_up,
      tooLarge: row.too_large,
      enqueueFailed: row.enqueue_failed,
    };
  }
}
