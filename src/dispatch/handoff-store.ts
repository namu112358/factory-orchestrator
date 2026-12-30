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
  review(issue: number, cause: "handoff" | "assigned", now: number): void;
  /** 担当者を待って起動を待たせているか、見直しの途中か */
  awaitsOwner(issue: number): boolean;
};

const jsonOf = (placed: readonly Placed[] | null): string | null =>
  placed === null ? null : JSON.stringify(placed);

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
      this.assigned(issue, live?.assignees ?? [], now);
      return;
    }
    const { assignee, seenAt, placed } = live === null ? kept : withLive(kept, live);
    this.host.sql.exec(
      "UPDATE issue_owners SET handoff = NULL, assignee = ?, seen_at = ?, placed = ? WHERE issue = ?",
      assignee,
      seenAt,
      jsonOf(placed),
      issue,
    );
    this.host.review(issue, "handoff", now);
  }

  /**
   * 担当者が入ったら、待たせている Issue と、担当者を読んだ後かもしれない見直し中の Issue だけを、すぐ見直させる（ほかも見直すと、
   * 見立ての付く前の Issue を拾う）
   */
  assigned(issue: number, assignees: readonly string[], now: number): void {
    if (assignees.length > 0 && this.host.awaitsOwner(issue))
      this.host.review(issue, "assigned", now);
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
