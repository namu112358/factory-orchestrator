import type { SqlExec } from "../d1/sql-meter.ts";
import type { Delivery } from "../director/contract.ts";
import {
  EMPTY_OWNER,
  handoffOf,
  loginKey,
  noteOwner,
  ownerOf as runOwnerOf,
  placedNow,
  type OwnerRecord,
  type People,
  type Placed,
} from "../flow/core/person.ts";
import type { Action } from "../flow/core/types.ts";

type AssignRecord = {
  kind: "action";
  id: string;
  action: Extract<Action, { type: "assign" }>;
  reason: string;
  deliveryId: null;
  at: number;
  processedAt: number;
  shadow: false;
};

/**
 * marker: 実装の札を最後に付けた人。runOwner: 今の回の持ち主（OwnerStore の runOwner）。placed: 仕組みが担当者に入れた人の控え
 */
export type IssueOwners = {
  marker: string | null;
  runOwner: string | null;
  placed: readonly Placed[];
};

/** オーケストレーターが渡すもの */
type OwnerStoreHost = {
  /** オーケストレーターの数える包み */
  sql: SqlExec;
  enqueue(record: AssignRecord): void;
  shadow(): boolean;
};

export function initOwnerTables(sql: SqlExec): void {
  sql.exec(`
      -- 回の持ち主の材料（Issue #125。core/person.ts）。Issue ごとに 1 行。
      -- marked_by・marked_at: 実装の札（next:implement）を最後に付けた人と、その出来事が GitHub で起きた時刻・
      -- assignee: 担当者のうち人の 1 人め・author: Issue を作った人・seen_at: assignee・author を書いた出来事の時刻・
      -- run_owner: 今の回を起動したときの持ち主（作業中の数を、人ごとに数えるのに使う）・
      -- placed: 仕組みが担当者に入れた人と時刻の JSON の並び（NULL は、控える前の版が書いたきりの行）
      CREATE TABLE IF NOT EXISTS issue_owners (
        issue INTEGER PRIMARY KEY,
        marked_by TEXT,
        marked_at INTEGER,
        assignee TEXT,
        author TEXT,
        seen_at INTEGER,
        run_owner TEXT,
        placed TEXT
      );
    `);
}

export function addOwnerColumns(
  addColumn: (table: string, column: string, type: string) => void,
): void {
  addColumn("issue_owners", "placed", "TEXT");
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
        placed: string | null;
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
      placed: row.placed === null ? null : (JSON.parse(row.placed) as Placed[]),
    };
  }

  /** 出来事に載った人を覚える。担当者を付けた・外しただけの出来事は番の出来事にならないので、時刻は人の側にある */
  noteDelivery({ issue, event, people }: Delivery, now: number, ownMarkAt: number | null): void {
    const at = event?.at ?? people?.at;
    if (people && at !== undefined) this.notePeople(issue, people, { at, now, ownMarkAt });
  }

  /**
   * Issue の出来事の人を、回の持ち主の材料に足す（src/flow/core/person.ts の noteOwner）。担当者でない人が実装の札を付けていれば、
   * 担当者を替える頼みを積む（影のときは積まない）。at は GitHub で起きた時刻
   */
  notePeople(
    issue: number,
    people: People,
    { at, now, ownMarkAt }: { at: number; now: number; ownMarkAt: number | null },
  ): void {
    const known = this.loadOwner(issue);
    const record = known ?? EMPTY_OWNER;
    const next = noteOwner(record, people, at);
    this.sql.exec(
      `INSERT INTO issue_owners (issue, marked_by, marked_at, assignee, author, seen_at, run_owner, placed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (issue) DO UPDATE SET
         marked_by = excluded.marked_by, marked_at = excluded.marked_at, assignee = excluded.assignee,
         author = excluded.author, seen_at = excluded.seen_at, placed = excluded.placed`,
      issue,
      next.markedBy,
      next.markedAt,
      next.assignee,
      next.author,
      next.seenAt,
      known?.runOwner ?? null,
      next.placed === null ? null : JSON.stringify(next.placed),
    );
    const handoff = handoffOf(record, people, at, ownMarkAt);
    if (handoff !== null && !this.host.shadow()) this.enqueueHandoff(issue, handoff, now);
  }

  private enqueueHandoff(issue: number, login: string, now: number): void {
    this.host.enqueue({
      kind: "action",
      id: crypto.randomUUID(),
      action: { type: "assign", issue, login },
      reason: "marked",
      deliveryId: null,
      at: now,
      processedAt: now,
      shadow: false,
    });
  }

  of(issue: number): IssueOwners {
    const record = this.loadOwner(issue);
    return {
      marker: record?.markedBy ?? null,
      runOwner: this.runOwner(issue),
      placed: placedNow(record?.placed ?? null),
    };
  }

  /** 仕組みがこの人を担当者に入れると、書く前に控える。at が null なら、担当者にできなかったので控えを消す */
  place(issue: number, login: string, at: number | null): void {
    const others = this.of(issue).placed.filter((p) => loginKey(p.login) !== loginKey(login));
    this.sql.exec(
      `INSERT INTO issue_owners (issue, placed) VALUES (?, ?)
       ON CONFLICT (issue) DO UPDATE SET placed = excluded.placed`,
      issue,
      JSON.stringify(at === null ? others : [...others, { login, at }]),
    );
  }

  /** 今の持ち主（担当者 → 実装の札を付けた人 → 作った人。分からなければ null） */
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
