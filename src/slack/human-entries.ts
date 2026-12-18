import type { SqlExec } from "../d1/sql-meter.ts";
import type { AccountRestStore } from "../dispatch/account-rest-store.ts";
import { HUMAN_REMIND_MS } from "../flow/core/rules.ts";
import type { HumanReason } from "../flow/core/types.ts";
import {
  entryIdOf,
  remindId,
  type DmNotice,
  type HumanEntry,
  type RestNotice,
} from "./core/slack.ts";

/** 1 回にキューへ渡す知らせの行の数（キューの sendBatch は 1 回に 100 件まで） */
const NOTICE_CHUNK = 50;

/**
 * 影の間に人の番に入った Issue の、送らなかった知らせ（D1 の slack_notices に skipped で残す）。
 * live のときは積まない（知らせは human_entries から送り、結果はキューの受け手が残す）
 */
export type NoticeRecord = {
  kind: "notice";
  id: string;
  issue: number;
  reason: HumanReason;
  at: number;
};

type HumanEntryRow = {
  issue: number;
  id: string;
  reason: HumanReason;
  pr: number | null;
  comment_id: number | null;
};

/** 問いのコメントの番号は、答え待ちの入りだけが持つ */
const dmNotice = (r: HumanEntryRow, id: string): DmNotice => ({
  kind: "dm",
  id,
  issue: r.issue,
  reason: r.reason,
  pr: r.pr,
  ...(r.comment_id === null ? {} : { commentId: r.comment_id }),
});

/** 指揮が渡すもの。差し替えの口を引けるよう、env・enqueue・notify などは呼ぶたびに指揮から引く */
export type HumanEntriesHost = {
  /** 指揮の数える包み */
  sql: SqlExec;
  now(): number;
  shadow(): boolean;
  enqueue(record: NoticeRecord): void;
  /** 影でないときに、DM の知らせを送る口 */
  notify(notices: (DmNotice | RestNotice)[]): Promise<void>;
  /** 台帳でその Issue が今も人待ちか */
  waitingNow(issue: number): boolean;
  accountRest(): AccountRestStore;
};

// 人待ちの入り（Issue #71）。人待ちにいる Issue ごとに 1 行。入るたびに作り直す。
// id: 入りごとの ID（DM の知らせの ID。配り直しでも同じ）・reason: 知らせる理由（core/slack.ts。NULL は知らせない）・
// since: 入った時刻（指揮の時計）・pr: 入った時の Issue の PR（無ければ NULL）・
// queued: DM の知らせをキューに渡したか（1: 渡した・送らないと決めた。0: まだ。渡せなければ次の書き込みで渡し直す）
// remind_at・reminded は後から足した列（下の addColumn。Issue #197）
export function initHumanEntriesTable(sql: SqlExec): void {
  sql.exec(`
      CREATE TABLE IF NOT EXISTS human_entries (
        issue INTEGER PRIMARY KEY,
        id TEXT NOT NULL,
        reason TEXT,
        since INTEGER NOT NULL,
        pr INTEGER,
        queued INTEGER NOT NULL
      );
    `);
}

// human_entries.remind_at: 人待ちの再通知を送る時刻（入った時刻 + HUMAN_REMIND_MS。NULL は送らない。前からある行は NULL）
// human_entries.reminded: 再通知をキューに渡したか（1: 渡した・送らないと決めた。0: まだ。前からある行は 0）
export function addHumanEntryRemindColumns(
  addColumn: (table: string, column: string, type: string) => void,
): void {
  addColumn("human_entries", "remind_at", "INTEGER");
  addColumn("human_entries", "reminded", "INTEGER NOT NULL DEFAULT 0");
}

// human_entries.comment_id: 答え待ちの入りに、入ったときのいちばん新しい回の claims.comment_id を写したもの（DM に問いの文を出す）
export function addHumanEntryCommentColumn(
  addColumn: (table: string, column: string, type: string) => void,
): void {
  addColumn("human_entries", "comment_id", "INTEGER");
}

/**
 * 人待ちの入り（表 human_entries）と、DM の知らせ（人待ち・再通知・休み）を送る側。
 * トランザクションは張らない（呼ぶ側の指揮の RPC の口が張る）
 */
export class HumanEntryStore {
  private readonly host: HumanEntriesHost;

  constructor(host: HumanEntriesHost) {
    this.host = host;
  }

  private get sql(): SqlExec {
    return this.host.sql;
  }

  /**
   * 人待ちの入りを書き直す。why: 知らせる理由（null は知らせない）。
   * 理由のある入りは、入ってから HUMAN_REMIND_MS 後に再通知を 1 回送る（入り直すたびに作り直す）
   */
  enter(issue: number, why: HumanReason | null, now: number): void {
    const id = crypto.randomUUID();
    const shadow = this.host.shadow();
    // その Issue の PR（いちばん新しいもの。閉じた PR も。PR が閉じて人待ちになったときに、その PR を示す）
    const pr =
      this.sql
        .exec<{ pr: number }>(
          "SELECT pr FROM pulls WHERE issue = ? ORDER BY pr DESC LIMIT 1",
          issue,
        )
        .toArray()[0]?.pr ?? null;
    // 答え待ちは、止めた回（いちばん新しい回）が `/done` で渡した問いのコメント
    const commentId =
      why === "answer"
        ? (this.sql
            .exec<{ comment_id: number | null }>(
              "SELECT comment_id FROM claims WHERE issue = ? ORDER BY run DESC LIMIT 1",
              issue,
            )
            .toArray()[0]?.comment_id ?? null)
        : null;
    this.sql.exec(
      `INSERT INTO human_entries (issue, id, reason, since, pr, queued, remind_at, reminded, comment_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT (issue) DO UPDATE SET
         id = excluded.id, reason = excluded.reason, since = excluded.since, pr = excluded.pr,
         queued = excluded.queued, remind_at = excluded.remind_at, reminded = 0,
         comment_id = excluded.comment_id`,
      issue,
      id,
      why,
      now,
      pr,
      why === null || shadow ? 1 : 0,
      why === null ? null : now + HUMAN_REMIND_MS,
      commentId,
    );
    if (why !== null && shadow)
      this.host.enqueue({ kind: "notice", id, issue, reason: why, at: now });
  }

  /**
   * 人待ちの Issue のうち、知らせる理由のもの。人待ちに入った古い順。
   * 見直しの表 plan_issues（src/director/plan.ts が持つ）と JOIN して、今の番が人待ちの入りだけを返す
   */
  entries(): HumanEntry[] {
    return this.sql
      .exec<{ issue: number; reason: HumanReason; since: number }>(
        `SELECT h.issue, h.reason, h.since FROM human_entries h JOIN plan_issues i ON i.issue = h.issue
           WHERE h.reason IS NOT NULL AND i.phase = 'human-wait' ORDER BY h.since, h.issue`,
      )
      .toArray()
      .map((r) => ({ issue: r.issue, reason: r.reason, since: r.since }));
  }

  /** その入り（id）が、まだ今の人待ちの入りか。再通知の ID（`:remind` 付き）は、印を外した入りの id で確かめる */
  isEntry(issue: number, id: string): boolean {
    const found = this.sql
      .exec("SELECT 1 FROM human_entries WHERE issue = ? AND id = ?", issue, entryIdOf(id))
      .toArray();
    return found.length > 0 && this.host.waitingNow(issue);
  }

  /**
   * まだキューに渡していない DM の知らせを渡す。渡せなくても例外を投げない（起動・ラベルの写しを止めない。
   * 送り待ちのまま残り、次の書き込みかアラームで渡し直す。受け手が知らせの ID で重複を捨てる）
   */
  async sendPending(): Promise<void> {
    await this.sendDueReminders();
    await this.sendRestNotices();
    const rows = this.sql
      .exec<HumanEntryRow>(
        "SELECT issue, id, reason, pr, comment_id FROM human_entries WHERE queued = 0 ORDER BY since LIMIT ?",
        NOTICE_CHUNK,
      )
      .toArray();
    if (rows.length === 0) return;
    if (this.host.shadow()) return;
    try {
      await this.host.notify(rows.map((r) => dmNotice(r, r.id)));
    } catch (error) {
      console.error("人待ちの知らせをキューに渡せませんでした", error);
      return;
    }
    for (const r of rows) {
      // 渡している間に入り直した（id が替わった）行は、新しい入りなので印を付けない
      this.sql.exec(
        "UPDATE human_entries SET queued = 1 WHERE issue = ? AND id = ?",
        r.issue,
        r.id,
      );
    }
  }

  /**
   * まだキューに渡していない休みの知らせを渡す（持ち主ごと・全部休みのひと続きごとに 1 回）。影では行を作るときに
   * 印を付けるので、ここには来ない。渡せなくても例外を投げない（残して、次の書き込みかアラームで渡し直す。受け手が ID で重複を捨てる）
   */
  private async sendRestNotices(): Promise<void> {
    const rest = this.host.accountRest();
    const rows = rest.unsentRestNotices();
    if (rows.length === 0 || this.host.shadow()) return;
    try {
      await this.host.notify(
        rows.map((r) => ({
          kind: "rest",
          id: r.id,
          owner: r.owner === "" ? null : r.owner,
          until: r.until,
        })),
      );
    } catch (error) {
      console.error("休みの知らせをキューに渡せませんでした", error);
      return;
    }
    // 渡している間に解けて入り直した（id が替わった）行は、新しいひと続きなので印を付けない
    for (const r of rows) {
      rest.markRestNoticeQueued(r.owner, r.id);
    }
  }

  /**
   * 時刻の来た人待ちの再通知を渡す（入りごとに 1 回。知らせの ID は入りの id に `:remind` を付けたもの）。
   * もう人待ちでない Issue の行は、送らずに印だけ付ける。影のときは送らず、送らないと決めた記録を積む。
   * 渡せなくても例外を投げない（送り待ちのまま残り、次の書き込みかアラームで渡し直す。受け手が知らせの ID で重複を捨てる）
   */
  private async sendDueReminders(): Promise<void> {
    const now = this.host.now();
    const rows = this.sql
      .exec<HumanEntryRow>(
        `SELECT issue, id, reason, pr, comment_id FROM human_entries
         WHERE reminded = 0 AND remind_at IS NOT NULL AND remind_at <= ? AND reason IS NOT NULL
         ORDER BY remind_at LIMIT ?`,
        now,
        NOTICE_CHUNK,
      )
      .toArray();
    if (rows.length === 0) return;
    const mark = (r: { issue: number; id: string }) =>
      this.sql.exec(
        "UPDATE human_entries SET reminded = 1 WHERE issue = ? AND id = ?",
        r.issue,
        r.id,
      );
    const due = rows.filter((r) => {
      if (this.host.waitingNow(r.issue)) return true;
      mark(r);
      return false;
    });
    if (due.length === 0) return;
    if (this.host.shadow()) {
      for (const r of due) {
        this.host.enqueue({
          kind: "notice",
          id: remindId(r.id),
          issue: r.issue,
          reason: r.reason,
          at: now,
        });
        mark(r);
      }
      return;
    }
    try {
      await this.host.notify(due.map((r) => ({ ...dmNotice(r, remindId(r.id)), remind: true })));
    } catch (error) {
      console.error("人待ちの再通知をキューに渡せませんでした", error);
      return;
    }
    // 渡している間に入り直した（id が替わった）行は、新しい入りなので印を付けない
    for (const r of due) mark(r);
  }

  /**
   * まだ来ていない人待ちの再通知の、いちばん近い時刻（無ければ null）。時刻の来た再通知は unsentNoticeCount が数え、
   * 渡せなければ RETRY_MS 後に渡し直す（過ぎた時刻でアラームを詰めて回さない）
   */
  nextReminder(now: number): number | null {
    return this.sql
      .exec<{ at: number | null }>(
        `SELECT MIN(remind_at) AS at FROM human_entries
         WHERE reminded = 0 AND remind_at IS NOT NULL AND remind_at > ? AND reason IS NOT NULL`,
        now,
      )
      .one().at;
  }

  /** 時刻の来た再通知・休みの知らせを含む */
  hasUnsent(): boolean {
    if (this.host.accountRest().hasUnsentRestNotice()) return true;
    return (
      this.sql
        .exec(
          `SELECT 1 FROM human_entries
           WHERE queued = 0
              OR (reminded = 0 AND remind_at IS NOT NULL AND remind_at <= ? AND reason IS NOT NULL)
           LIMIT 1`,
          this.host.now(),
        )
        .toArray().length > 0
    );
  }
}
