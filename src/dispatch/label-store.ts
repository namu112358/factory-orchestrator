import type { SqlExec } from "../d1/sql-meter.ts";
import type { BeginLabel } from "../director/contract.ts";
import { isMark } from "../flow/core/person.ts";
import type { LabelSync } from "./core/dispatch.ts";

/** ラベルを写す手が空いた時間。この間に同じ Issue の別の写しが来たら、後で受け直す（写しを 1 つずつ書く） */
const LABEL_LEASE_MS = 3 * 60_000;

type LabelRow = {
  seq: number;
  written_seq: number;
  written_at: number | null;
  lease_seq: number | null;
  lease_until: number | null;
};

/** オーケストレーターが渡すもの */
type LabelStoreHost = {
  /** オーケストレーターの数える包み */
  sql: SqlExec;
  /** 人待ちの理由のラベルを書き終えた・外し終えた時刻を台帳に書く */
  labelWritten(sync: LabelSync, now: number): void;
};

export function initLabelsTable(sql: SqlExec): void {
  sql.exec(`
      CREATE TABLE IF NOT EXISTS labels (
        issue INTEGER PRIMARY KEY,
        seq INTEGER NOT NULL,
        written_seq INTEGER NOT NULL DEFAULT 0,
        written_at INTEGER,
        lease_seq INTEGER,
        lease_until INTEGER
      );
    `);
}

// labels.gave_up_seq・gave_up_at: 受け手が書くのをあきらめた、いちばん新しい写しの番号と時刻（無い行は NULL）
export function addLabelColumns(
  addColumn: (table: string, column: string, type: string) => void,
): void {
  addColumn("labels", "gave_up_seq", "INTEGER");
  addColumn("labels", "gave_up_at", "INTEGER");
  // labels.mark_at: 実装の札を付ける写しを書き始めた、いちばん新しい時刻
  addColumn("labels", "mark_at", "INTEGER");
}

/**
 * ラベルの写し（表 labels）。
 * トランザクションは張らない（呼ぶ側のオーケストレーターの RPC の口が張る）
 */
export class LabelStore {
  private readonly host: LabelStoreHost;

  constructor(host: LabelStoreHost) {
    this.host = host;
  }

  private get sql(): SqlExec {
    return this.host.sql;
  }

  begin(sync: LabelSync, now: number): BeginLabel {
    const row = this.loadLabel(sync.issue);
    if (!row || sync.seq < row.seq || sync.seq <= row.written_seq) {
      return { go: false, reason: "stale" };
    }
    // 写しは今の姿との差分で、書いてよいかは見直しで決めた
    if (row.lease_until !== null && row.lease_until > now && row.lease_seq !== sync.seq) {
      const retryAfterSeconds = Math.max(1, Math.ceil((row.lease_until - now) / 1000));
      return { go: false, reason: "busy", retryAfterSeconds };
    }
    this.sql.exec(
      "UPDATE labels SET lease_seq = ?, lease_until = ? WHERE issue = ?",
      sync.seq,
      now + LABEL_LEASE_MS,
      sync.issue,
    );
    // 札の Webhook は、書き終えた知らせ（end）より先に届きうるので、書く前に残す
    if (sync.add.some(isMark))
      this.sql.exec("UPDATE labels SET mark_at = ? WHERE issue = ?", now, sync.issue);
    return { go: true };
  }

  /** オーケストレーターが実装の札を書き始めた、いちばん新しい時刻 */
  markAt(issue: number): number | null {
    const [row] = this.sql
      .exec<{ mark_at: number | null }>("SELECT mark_at FROM labels WHERE issue = ?", issue)
      .toArray();
    return row?.mark_at ?? null;
  }

  end(sync: LabelSync, written: boolean, gaveUp: boolean, now: number): void {
    if (gaveUp && !written) {
      this.sql.exec(
        `UPDATE labels SET gave_up_seq = ?, gave_up_at = ?
           WHERE issue = ? AND (gave_up_seq IS NULL OR gave_up_seq < ?)`,
        sync.seq,
        now,
        sync.issue,
        sync.seq,
      );
    }
    this.sql.exec(
      `UPDATE labels SET lease_seq = NULL, lease_until = NULL
         WHERE issue = ? AND lease_seq = ?`,
      sync.issue,
      sync.seq,
    );
    if (written) {
      this.sql.exec(
        `UPDATE labels SET written_seq = ?, written_at = ?
           WHERE issue = ? AND written_seq < ?`,
        sync.seq,
        now,
        sync.issue,
        sync.seq,
      );
      // 人待ちの理由のラベルを書き終えた・外し終えた時刻を台帳に書く
      this.host.labelWritten(sync, now);
    }
  }

  /** 答えの控えに、Issue ごとの gaveUp（無ければ null）を足す */
  withGaveUp<T extends { issue: number }>(
    views: readonly T[],
  ): (T & { labelGaveUp: { seq: number; at: number } | null })[] {
    const gaveUp = this.gaveUp();
    return views.map((v) => ({ ...v, labelGaveUp: gaveUp.get(v.issue) ?? null }));
  }

  /** 受け手が書くのをあきらめ、まだ後の写しで書き直していない写し（Issue ごと） */
  private gaveUp(): Map<number, { seq: number; at: number }> {
    return new Map(
      this.sql
        .exec<{ issue: number; gave_up_seq: number; gave_up_at: number }>(
          `SELECT issue, gave_up_seq, gave_up_at FROM labels
             WHERE gave_up_seq IS NOT NULL AND gave_up_at IS NOT NULL AND gave_up_seq > written_seq`,
        )
        .toArray()
        .map((r) => [r.issue, { seq: r.gave_up_seq, at: r.gave_up_at }] as const),
    );
  }

  private loadLabel(issue: number): LabelRow | null {
    const rows = this.sql
      .exec<LabelRow>(
        "SELECT seq, written_seq, written_at, lease_seq, lease_until FROM labels WHERE issue = ?",
        issue,
      )
      .toArray();
    return rows[0] ?? null;
  }

  /** ラベルの写しに、Issue ごとの番号を付ける（いちばん新しい写しが、いちばん大きい番号） */
  nextLabelSeq(issue: number): number {
    return this.sql
      .exec<{ seq: number }>(
        `INSERT INTO labels (issue, seq) VALUES (?, 1)
         ON CONFLICT (issue) DO UPDATE SET seq = seq + 1
         RETURNING seq`,
        issue,
      )
      .one().seq;
  }
}
