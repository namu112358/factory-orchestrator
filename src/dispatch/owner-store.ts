import type { SqlExec } from "../d1/sql-meter.ts";
import type { Delivery } from "../director/contract.ts";
import {
  EMPTY_OWNER,
  handoffOf,
  noteOwner,
  ownerOf as runOwnerOf,
  placedNow,
  type People,
  type Placed,
  unassigned,
} from "../flow/core/person.ts";
import { HandoffStore, type HandoffStoreHost, jsonOf } from "./handoff-store.ts";
import { loadOwner } from "./owner-row.ts";

export type { AssignResult, HandoffStoreHost } from "./handoff-store.ts";

/**
 * marker: 実装の札を最後に付けた人。runOwner: 今の回の持ち主（OwnerStore の runOwner）。placed: 仕組みが担当者に入れた人の控え。
 * running: 回が今動いている
 */
export type IssueOwners = {
  marker: string | null;
  runOwner: string | null;
  placed: readonly Placed[];
  running: boolean;
};

export function initOwnerTables(sql: SqlExec): void {
  sql.exec(`
      -- 回の持ち主の材料（Issue #125。core/person.ts）。Issue ごとに 1 行。
      -- marked_by・marked_at: 実装の札（next:implement）を最後に付けた人と、その出来事が GitHub で起きた時刻・
      -- assignee: 担当者のうち人の 1 人め・author: Issue を作った人・seen_at: assignee・author を書いた出来事の時刻・
      -- run_owner: 今の回を起動したときの持ち主（作業中の数を、人ごとに数えるのに使う）・
      -- placed: 仕組みが担当者に入れた人と時刻の JSON の並び（NULL は、控える前の版が書いたきりの行）・
      -- handoff: 書き終えていない付け替えの、担当者にする人と頼んだ時刻の JSON・
      -- assignees: 担当者の全員（bot も）の JSON の並び（NULL は、控える前の版が書いたきりの行）
      CREATE TABLE IF NOT EXISTS issue_owners (
        issue INTEGER PRIMARY KEY,
        marked_by TEXT,
        marked_at INTEGER,
        assignee TEXT,
        author TEXT,
        seen_at INTEGER,
        run_owner TEXT,
        placed TEXT,
        handoff TEXT,
        assignees TEXT
      );
    `);
}

export function addOwnerColumns(
  addColumn: (table: string, column: string, type: string) => void,
): void {
  addColumn("issue_owners", "placed", "TEXT");
  addColumn("issue_owners", "handoff", "TEXT");
  addColumn("issue_owners", "assignees", "TEXT");
}

/** 回の持ち主（表 issue_owners）。トランザクションは張らない（呼ぶ側のオーケストレーターの RPC の口が張る） */
export class OwnerStore {
  readonly handoffs: HandoffStore;
  private readonly host: HandoffStoreHost;
  private readonly sql: SqlExec;

  constructor(host: HandoffStoreHost) {
    this.host = host;
    this.sql = host.sql;
    this.handoffs = new HandoffStore(host);
  }

  /** 出来事に載った人を覚える。担当者を付けた・外しただけの出来事は番の出来事にならないので、時刻は人の側にある */
  noteDelivery(
    { issue, event, people }: Delivery,
    clock: { now: number; ownMarkAt: number | null },
  ): void {
    const at = event?.at ?? people?.at;
    if (!people || at === undefined) return;
    this.notePeople(issue, people, { at, ...clock });
    // 番の出来事は、受けた側が見直しに積む
    if (event === null)
      this.host.assigned({ issue, assignees: people.assignees ?? [], now: clock.now });
  }

  /**
   * Issue の出来事の人を、回の持ち主の材料に足す（src/flow/core/person.ts の noteOwner）。担当者でない人が実装の札を付けていれば、
   * 担当者を替える頼みを積む。at は GitHub で起きた時刻
   */
  notePeople(
    issue: number,
    people: People,
    { at, now, ownMarkAt }: { at: number; now: number; ownMarkAt: number | null },
  ): void {
    const known = loadOwner(this.sql, issue);
    const record = known ?? EMPTY_OWNER;
    const next = noteOwner(record, people, at);
    this.sql.exec(
      `INSERT INTO issue_owners (issue, marked_by, marked_at, assignee, assignees, author, seen_at, run_owner, placed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (issue) DO UPDATE SET
         marked_by = excluded.marked_by, marked_at = excluded.marked_at, assignee = excluded.assignee,
         assignees = excluded.assignees, author = excluded.author, seen_at = excluded.seen_at, placed = excluded.placed`,
      issue,
      next.markedBy,
      next.markedAt,
      next.assignee,
      jsonOf(next.assignees),
      next.author,
      next.seenAt,
      known?.runOwner ?? null,
      jsonOf(next.placed),
    );
    const handoff = handoffOf(record, people, at, ownMarkAt);
    if (handoff !== null) this.handoffs.ask(issue, { login: handoff, at: now });
  }

  of(issue: number, now: number): IssueOwners {
    const record = loadOwner(this.sql, issue);
    return {
      marker: record?.markedBy ?? null,
      runOwner: this.runOwner(issue),
      placed: placedNow(record?.placed ?? null),
      running: this.host.running(issue, now),
    };
  }

  /** assignees は、GitHub から読んだ担当者 */
  unassigned(issue: number, assignees: readonly string[]): boolean {
    return unassigned(loadOwner(this.sql, issue), assignees);
  }

  /** 担当者の全員（bot も）。分からなければ null */
  assignees(issue: number): readonly string[] | null {
    return loadOwner(this.sql, issue)?.assignees ?? null;
  }

  /** 今の持ち主（担当者 → 実装の札を付けた人 → 作った人。分からなければ null） */
  currentOwner(issue: number): string | null {
    return runOwnerOf(loadOwner(this.sql, issue))?.login ?? null;
  }

  /** 今の回の持ち主（回を起動したときの持ち主。まだ起動していなければ今の持ち主） */
  runOwner(issue: number): string | null {
    const record = loadOwner(this.sql, issue);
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
