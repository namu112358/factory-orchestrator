/** このリポジトリの PR に付いた門のチェックを覚える（表は plan-store.ts の plan_gates。docs/design/director.md の Issue #878） */
import { GATE_KNOWN_MS } from "../flow/core/rules.ts";
import type { ObservedPull } from "../github/core/observe.ts";
import type { PlanSql } from "./plan-store.ts";

/** 見直しのたびに書かないよう、前に書いてからこの長さが過ぎたときだけ時刻を進める */
const GATE_NOTE_MS = 60 * 60_000;

export function noteGates(sql: PlanSql, pull: ObservedPull | null, now: number): void {
  for (const name of pull?.gateSeen ?? []) {
    sql.exec(
      `INSERT INTO plan_gates (name, seen_at) VALUES (?, ?)
       ON CONFLICT (name) DO UPDATE SET seen_at = excluded.seen_at WHERE seen_at <= excluded.seen_at - ?`,
      name,
      now,
      GATE_NOTE_MS,
    );
  }
}

export function knownGates(sql: PlanSql, now: number): string[] {
  return sql
    .exec<{ name: string }>("SELECT name FROM plan_gates WHERE seen_at > ?", now - GATE_KNOWN_MS)
    .toArray()
    .map((r) => r.name);
}
