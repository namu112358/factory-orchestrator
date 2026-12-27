import { permissionFresh } from "./core/github.ts";

// 変更を求めるレビューの書き手について、GitHub に聞いた書き込みの権限。login は小文字。
// writer: 書き込みの権限があるか（1・0）・asked_at: 聞いた時刻（オーケストレーターの時計）。PERMISSION_CACHE_MS の間は聞き直さない。
// 聞けなかった（上限・誤り）ことは覚えない（次のレビューで聞き直す）
// github は d1 を読まない（向きの表）ので、sql の型（d1 の SqlExec と同じ形）はここに書く
export function initReviewerPermissionsTable(sql: Pick<SqlStorage, "exec">): void {
  sql.exec(`
      CREATE TABLE IF NOT EXISTS reviewer_permissions (
        login TEXT PRIMARY KEY,
        writer INTEGER NOT NULL,
        asked_at INTEGER NOT NULL
      );
    `);
}

/** 書き手の書き込みの権限の覚え（表 reviewer_permissions） */
export class ReviewerPermissions {
  /** オーケストレーターの数える包み */
  private readonly sql: Pick<SqlStorage, "exec">;

  constructor(sql: Pick<SqlStorage, "exec">) {
    this.sql = sql;
  }

  /** 聞いてから PERMISSION_CACHE_MS の間（core の permissionFresh）なら true・false、覚えていない・古ければ null */
  get(login: string, now: number): boolean | null {
    const row = this.sql
      .exec<{ writer: number; asked_at: number }>(
        "SELECT writer, asked_at FROM reviewer_permissions WHERE login = ?",
        login.toLowerCase(),
      )
      .toArray()[0];
    if (!row || !permissionFresh(row.asked_at, now)) return null;
    return row.writer === 1;
  }

  remember(login: string, writer: boolean, now: number): void {
    this.sql.exec(
      `INSERT INTO reviewer_permissions (login, writer, asked_at) VALUES (?, ?, ?)
         ON CONFLICT (login) DO UPDATE SET writer = excluded.writer, asked_at = excluded.asked_at`,
      login.toLowerCase(),
      writer ? 1 : 0,
      now,
    );
  }
}
