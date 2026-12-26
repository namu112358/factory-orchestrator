import type { SqlExec } from "../d1/sql-meter.ts";
import {
  EMPTY_OWNER,
  noteOwner,
  ownerOf as runOwnerOf,
  type OwnerRecord,
  type People,
} from "../flow/core/person.ts";

/** オーケストレーターが渡すもの */
export type OwnerStoreHost = {
  /** オーケストレーターの数える包み */
  sql: SqlExec;
};

export function initOwnerTables(sql: SqlExec): void {
  sql.exec(`
      -- 回の持ち主の材料（Issue #125。core/person.ts）。Issue ごとに 1 行。
      -- marked_by・marked_at: 着手の札（next:implement・refine）を最後に付けた人と、その出来事が GitHub で起きた時刻・
      -- assignee: 担当者の 1 人め・author: Issue を作った人・seen_at: assignee・author を書いた出来事の時刻・
      -- run_owner: 今の回を起動したときの持ち主（作業中の数を、人ごとに数えるのに使う）
      CREATE TABLE IF NOT EXISTS issue_owners (
        issue INTEGER PRIMARY KEY,
        marked_by TEXT,
        marked_at INTEGER,
        assignee TEXT,
        author TEXT,
        seen_at INTEGER,
        run_owner TEXT
      );
    `);
}

/** 回の持ち主（表 issue_owners）。トランザクションは張らない（呼ぶ側のオーケストレーターの RPC の口が張る） */
export class OwnerStore {
  private readonly host: OwnerStoreHost;

  constructor(host: OwnerStoreHost) {
    this.host = host;
  }

  private get sql(): SqlExec {
    return this.host.sql;
  }

  private loadOwner(issue: number): (OwnerRecord & { runOwner: string | null }) | null {
    const row = this.sql
      .exec<{
        marked_by: string | null;
        marked_at: number | null;
        assignee: string | null;
        author: string | null;
        seen_at: number | null;
        run_owner: string | null;
      }>("SELECT * FROM issue_owners WHERE issue = ?", issue)
      .toArray()[0];
    if (!row) return null;
    return {
      markedBy: row.marked_by,
      markedAt: row.marked_at,
      assignee: row.assignee,
      author: row.author,
      seenAt: row.seen_at,
      runOwner: row.run_owner,
    };
  }

  /** Issue の出来事の人を、回の持ち主の材料に足す（src/flow/core/person.ts の noteOwner） */
  notePeople(issue: number, people: People, at: number): void {
    const known = this.loadOwner(issue);
    const next = noteOwner(known ?? EMPTY_OWNER, people, at);
    this.sql.exec(
      `INSERT INTO issue_owners (issue, marked_by, marked_at, assignee, author, seen_at, run_owner)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (issue) DO UPDATE SET
         marked_by = excluded.marked_by, marked_at = excluded.marked_at, assignee = excluded.assignee,
         author = excluded.author, seen_at = excluded.seen_at`,
      issue,
      next.markedBy,
      next.markedAt,
      next.assignee,
      next.author,
      next.seenAt,
      known?.runOwner ?? null,
    );
  }

  /** 今の持ち主（札を付けた人 → 担当者 → 作った人。分からなければ null） */
  currentOwner(issue: number): string | null {
    return runOwnerOf(this.loadOwner(issue))?.login ?? null;
  }

  /** 今の回の持ち主（回を起動したときの持ち主。まだ起動していなければ今の持ち主） */
  runOwner(issue: number): string | null {
    const record = this.loadOwner(issue);
    return record?.runOwner ?? runOwnerOf(record)?.login ?? null;
  }

  /** 起動を頼むときに、今の持ち主をその回の持ち主として覚え、返す */
  fixRunOwner(issue: number): string | null {
    const owner = this.currentOwner(issue);
    this.sql.exec(
      `INSERT INTO issue_owners (issue, run_owner) VALUES (?, ?)
       ON CONFLICT (issue) DO UPDATE SET run_owner = excluded.run_owner`,
      issue,
      owner,
    );
    return owner;
  }
}
