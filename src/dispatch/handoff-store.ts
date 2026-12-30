import type { SqlExec } from "../d1/sql-meter.ts";
import { loginKey, placedNow } from "../flow/core/person.ts";
import type { Action } from "../flow/core/types.ts";
import { handedOver, type Handoff, handoffUntil } from "./core/assign.ts";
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

/** オーケストレーターが渡すもの */
export type HandoffStoreHost = {
  /** オーケストレーターの数える包み */
  sql: SqlExec;
  enqueue(record: AssignRecord): void;
  shadow(): boolean;
  /** その Issue を、すぐに見直させる */
  review(issue: number, now: number): void;
};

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
      action: { type: "assign", issue, login },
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
   * 受け手が、頼みを書き終えたか、あきらめた。待たせていた起動を見直させる（書き込みの出来事が先に届いて、もう待たなくてよく
   * なっていても、その出来事では見直さないため）。後の頼みに替わっていれば、何もしない
   */
  settle(issue: number, result: { login: string; assigned: boolean }, now: number): void {
    const row = loadOwner(this.host.sql, issue);
    if (!row?.handoff || loginKey(row.handoff.login) !== loginKey(result.login)) return;
    const { assignee, seenAt } = result.assigned ? handedOver(row, result.login) : row;
    this.host.sql.exec(
      "UPDATE issue_owners SET handoff = NULL, assignee = ?, seen_at = ? WHERE issue = ?",
      assignee,
      seenAt,
      issue,
    );
    this.host.review(issue, now);
  }

  /** 仕組みがこの人を担当者に入れると、書く前に控える。at が null なら、担当者にできなかったので控えを消す */
  place(issue: number, login: string, at: number | null): void {
    const placed = placedNow(loadOwner(this.host.sql, issue)?.placed ?? null);
    const others = placed.filter((p) => loginKey(p.login) !== loginKey(login));
    this.host.sql.exec(
      `INSERT INTO issue_owners (issue, placed) VALUES (?, ?)
       ON CONFLICT (issue) DO UPDATE SET placed = excluded.placed`,
      issue,
      JSON.stringify(at === null ? others : [...others, { login, at }]),
    );
  }
}
