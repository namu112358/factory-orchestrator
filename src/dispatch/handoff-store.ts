import type { SqlExec } from "../d1/sql-meter.ts";
import { loginKey, type Placed, placedNow } from "../flow/core/person.ts";
import type { Action } from "../flow/core/types.ts";
import {
  gone,
  type Handoff,
  handoffUntil,
  type LiveAssignees,
  settles,
  withLive,
} from "./core/assign.ts";
import { loadOwner } from "./owner-row.ts";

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
 * 担当者を書く受け手が、頼みを終えた結果。login: 付け替えの頼みの、担当者にする人（空の担当者を埋める頼みなら null）。
 * live: 最後に読んだ担当者（何も読めなければ null）
 */
export type AssignResult =
  | { login: string; live: LiveAssignees | null }
  | { login: null; live: LiveAssignees };

/** オーケストレーターが渡すもの */
export type HandoffStoreHost = {
  /** オーケストレーターの数える包み */
  sql: SqlExec;
  enqueue(record: AssignRecord): void;
  shadow(): boolean;
  /** その Issue を、すぐに見直させる */
  review(issue: number, now: number): void;
  /** 回が今動いているか（起動を頼んだばかりの回も） */
  running(issue: number, now: number): boolean;
  /** 担当者を読んだ。担当者が入るのを待たせている Issue なら、すぐに見直させる */
  assigned(read: { issue: number; assignees: readonly string[]; now: number }): void;
};

export const jsonOf = (list: readonly unknown[] | null): string | null =>
  list === null ? null : JSON.stringify(list);

/** 仕組みが書く担当者の控えと、付け替えの頼み（表 issue_owners の placed・handoff）。トランザクションは張らない */
export class HandoffStore {
  private readonly host: HandoffStoreHost;

  constructor(host: HandoffStoreHost) {
    this.host = host;
  }

  /** 担当者を替える頼みを積み、書き終えるまで起動を待たせる（影のときは積まない） */
  ask(issue: number, handoff: Handoff): void {
    if (this.host.shadow()) return;
    const { login, at } = handoff;
    this.host.sql.exec(
      "UPDATE issue_owners SET handoff = ? WHERE issue = ?",
      JSON.stringify(handoff),
      issue,
    );
    this.host.enqueue({
      kind: "action",
      id: crypto.randomUUID(),
      action: { type: "assign", issue, login, at },
      reason: "marked",
      deliveryId: null,
      at,
      processedAt: at,
      shadow: false,
    });
  }

  /** 付け替えを待って起動を待たせるなら、待つ期限 */
  until(issue: number, now: number): number | null {
    const row = loadOwner(this.host.sql, issue);
    return row === null ? null : handoffUntil(row, row.handoff, now);
  }

  /**
   * 受け手が、頼みを書き終えたか、あきらめた。入らなかった人の控えを消し、待たせていた起動を見直させる（書き込みの出来事が先に
   * 届いて、もう待たなくてよくなっていても、その出来事では見直さないため）。後の頼みに替わっていれば、見直させない
   */
  settle(issue: number, { login, live }: AssignResult, now: number): void {
    const row = loadOwner(this.host.sql, issue);
    if (row === null) return;
    const kept = { ...row, placed: gone(row.placed, login, live ?? { assignees: [], at: now }) };
    if (!settles(row.handoff, login)) {
      this.write(issue, kept.placed);
      // 担当者を入れた Webhook を取りこぼしても、待たせた起動を進める
      this.host.assigned({ issue, assignees: live?.assignees ?? [], now });
      return;
    }
    const { assignee, assignees, seenAt, placed } = live === null ? kept : withLive(kept, live);
    this.host.sql.exec(
      "UPDATE issue_owners SET handoff = NULL, assignee = ?, assignees = ?, seen_at = ?, placed = ? WHERE issue = ?",
      assignee,
      jsonOf(assignees),
      seenAt,
      jsonOf(placed),
      issue,
    );
    this.host.review(issue, now);
  }

  /** 仕組みがこの人を担当者に入れると、書く前に控える */
  place(issue: number, login: string, at: number): void {
    const placed = placedNow(loadOwner(this.host.sql, issue)?.placed ?? null);
    const others = placed.filter((p) => loginKey(p.login) !== loginKey(login));
    this.write(issue, [...others, { login, at }]);
  }

  private write(issue: number, placed: readonly Placed[] | null): void {
    this.host.sql.exec(
      `INSERT INTO issue_owners (issue, placed) VALUES (?, ?)
       ON CONFLICT (issue) DO UPDATE SET placed = excluded.placed`,
      issue,
      jsonOf(placed),
    );
  }
}
