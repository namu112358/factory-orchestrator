import type { IssueTurnEvent } from "./core/github.ts";
import type { TurnEvent } from "./core/types.ts";
import { DIRECTOR_NAME } from "./director.ts";

type InboxRow = { delivery_id: string; issue: number; event: string };

/**
 * 受け箱（`director_inbox`）に、指揮へ渡す出来事を入れる文。受け口は、出来事・知らせと同じ batch で流す。
 * deliveryId を渡さないときは、同じ batch で直前に入れた知らせの行の id から `signal:<id>` を作る。
 */
export function inboxStatement(
  env: Env,
  deliveryId: string | null,
  input: IssueTurnEvent,
  receivedAt: number,
): D1PreparedStatement {
  const id = deliveryId === null ? "'signal:' || last_insert_rowid()" : "?";
  const binds = deliveryId === null ? [] : [deliveryId];
  return env.DB.prepare(
    `INSERT INTO director_inbox (delivery_id, issue, event, received_at)
     VALUES (${id}, ?, ?, ?)
     ON CONFLICT (delivery_id) DO NOTHING
     RETURNING delivery_id`,
  ).bind(...binds, input.issue, JSON.stringify(input.event), receivedAt);
}

async function forwardRow(env: Env, row: InboxRow): Promise<void> {
  await env.DIRECTOR.getByName(DIRECTOR_NAME).receive({
    deliveryId: row.delivery_id,
    issue: row.issue,
    event: JSON.parse(row.event) as TurnEvent,
  });
  await env.DB.prepare("UPDATE director_inbox SET forwarded_at = ? WHERE delivery_id = ?")
    .bind(Date.now(), row.delivery_id)
    .run();
}

/**
 * 受け箱の 1 つの出来事を、まだ指揮に渡していなければ渡し、渡せた印（forwarded_at）を付ける。
 * 渡したら true、渡すものが無ければ false。指揮に渡せなければ例外を投げる（印は付けない）。
 * 指揮は配送の ID で重複を捨てるので、印を付ける前に落ちて渡し直しても、状態は 2 回変わらない。
 */
export async function forwardDelivery(env: Env, deliveryId: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT delivery_id, issue, event FROM director_inbox
     WHERE delivery_id = ? AND forwarded_at IS NULL`,
  )
    .bind(deliveryId)
    .first<InboxRow>();
  if (!row) return false;
  await forwardRow(env, row);
  return true;
}

/**
 * まだ指揮に渡していない出来事を、受けた順に渡す（毎時の Cron から呼ぶ）。
 * 1 つ渡せなければ、順を崩さないよう、そこで止める。
 */
export async function forwardPending(
  env: Env,
  limit = 100,
): Promise<{ forwarded: number; failed: boolean }> {
  const { results } = await env.DB.prepare(
    `SELECT delivery_id, issue, event FROM director_inbox
     WHERE forwarded_at IS NULL ORDER BY received_at, delivery_id LIMIT ?`,
  )
    .bind(limit)
    .all<InboxRow>();
  let forwarded = 0;
  for (const row of results) {
    try {
      await forwardRow(env, row);
    } catch (error) {
      console.error("指揮へ渡し直せませんでした", row.delivery_id, error);
      return { forwarded, failed: true };
    }
    forwarded++;
  }
  return { forwarded, failed: false };
}
