import type { LabelChange } from "./core/echo.ts";
import type { People } from "./core/person.ts";
import type { PrFact } from "./core/pulls.ts";
import { afterForwardFailure, FORWARD_MAX_PER_RUN, FORWARD_PAGE_SIZE } from "./core/retry.ts";
import type { TurnEvent } from "./core/types.ts";
import { DIRECTOR_NAME } from "./director.ts";
import { repositoryOf } from "./repository.ts";

type InboxRow = {
  delivery_id: string;
  issue: number;
  event: string;
  change: string | null;
  people?: string | null;
  pull: string | null;
  received_at: number;
};

/**
 * 受け箱に入れる出来事。change: Issue のラベルの出来事の中身（指揮が、係の書き込みのこだまかを見分ける。core/echo.ts）。
 * pull: PR・チェック・レビューの事実（core/pulls.ts。指揮が台帳の pulls と D1 の実体・事実の表に書く）。
 * event が null の行は、事実だけを渡す（番の出来事にならない出来事。issue は、引けなければ 0）
 */
export type InboxInput = {
  issue: number;
  event: TurnEvent | null;
  change?: LabelChange;
  /** Issue の出来事の人（回の持ち主を決める。Issue #125。core/person.ts） */
  people?: People;
  pull?: PrFact;
};

/**
 * 受け箱（`director_inbox`）に、指揮へ渡す出来事を入れる文。受け口は、出来事・知らせと同じ batch で流す。
 * deliveryId を渡さないときは、同じ batch で直前に入れた知らせの行の id から `signal:<id>` を作る。
 */
export function inboxStatement(
  env: Env,
  deliveryId: string | null,
  input: InboxInput,
  receivedAt: number,
): D1PreparedStatement {
  const id = deliveryId === null ? "'signal:' || last_insert_rowid()" : "?";
  const binds = deliveryId === null ? [] : [deliveryId];
  return env.DB.prepare(
    `INSERT INTO director_inbox (delivery_id, issue, event, change, people, pull, received_at, repository)
     VALUES (${id}, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (repository, delivery_id) DO NOTHING
     RETURNING delivery_id`,
  ).bind(
    ...binds,
    input.issue,
    JSON.stringify(input.event),
    input.change ? JSON.stringify(input.change) : null,
    input.people ? JSON.stringify(input.people) : null,
    input.pull ? JSON.stringify(input.pull) : null,
    receivedAt,
    repositoryOf(env),
  );
}

async function forwardRow(env: Env, row: InboxRow): Promise<void> {
  await env.DIRECTOR.getByName(DIRECTOR_NAME).receive({
    deliveryId: row.delivery_id,
    issue: row.issue,
    event: JSON.parse(row.event) as TurnEvent | null,
    ...(row.change === null ? {} : { change: JSON.parse(row.change) as LabelChange }),
    ...(row.people ? { people: JSON.parse(row.people) as People } : {}),
    ...(row.pull === null ? {} : { pull: JSON.parse(row.pull) as PrFact }),
    receivedAt: row.received_at,
  });
  await env.DB.prepare(
    "UPDATE director_inbox SET forwarded_at = ? WHERE repository = ? AND delivery_id = ?",
  )
    .bind(Date.now(), repositoryOf(env), row.delivery_id)
    .run();
}

/**
 * 受け箱の 1 つの出来事を、まだ指揮に渡していなければ渡し、渡せた印（forwarded_at）を付ける。
 * 渡したら true、渡すものが無ければ false。指揮に渡せなければ例外を投げる（印は付けない）。
 * 指揮は配送の ID で重複を捨てるので、印を付ける前に落ちて渡し直しても、状態は 2 回変わらない。
 */
export async function forwardDelivery(env: Env, deliveryId: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT delivery_id, issue, event, change, people, pull, received_at FROM director_inbox
     WHERE repository = ? AND delivery_id = ? AND forwarded_at IS NULL`,
  )
    .bind(repositoryOf(env), deliveryId)
    .first<InboxRow>();
  if (!row) return false;
  await forwardRow(env, row);
  return true;
}

/** 毎時の渡し直しの答え。forwarded: 渡せた・failed: 失敗した（次の回に試す）・skipped: 失敗が続いて飛ばした・more: 上限で止め、残りがある */
export type ForwardResult = { forwarded: number; failed: number; skipped: number; more: boolean };

type PendingRow = InboxRow & { attempts: number };

/** 渡すのに失敗した回数を 1 つ上げ、決まった回数（core/retry.ts）に達したら飛ばした印を付ける。飛ばしたら true */
async function noteFailure(env: Env, row: PendingRow, error: unknown): Promise<boolean> {
  const next = afterForwardFailure(row.attempts);
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 200);
  await env.DB.prepare(
    `UPDATE director_inbox SET attempts = ?, last_error = ?, skipped_at = ?
     WHERE repository = ? AND delivery_id = ? AND forwarded_at IS NULL`,
  )
    .bind(next.attempts, message, next.skip ? Date.now() : null, repositoryOf(env), row.delivery_id)
    .run();
  return next.skip;
}

/**
 * まだ指揮に渡していない出来事を、受けた順に渡す（毎時の Cron から呼ぶ）。D1 を別のリポジトリの Worker と共有するので、
 * 自分のリポジトリ（GITHUB_REPOSITORY）の行だけを渡す（Issue #135）。
 * 1 つ渡せなくても止めずに次へ進む（指揮は古い出来事を捨てるので、順が入れ替わっても番は巻き戻らない）。
 * 失敗した出来事は失敗の回数を数え、決まった回数（MAX_FORWARD_ATTEMPTS）に達したら飛ばして記録に残す（skipped_at・last_error）。
 * ページ（pageSize 行）ずつ読み進め、1 回に試すのは maxRows 行まで。残りは次の回に渡す。
 */
export async function forwardPending(
  env: Env,
  o: { pageSize?: number; maxRows?: number } = {},
): Promise<ForwardResult> {
  const pageSize = o.pageSize ?? FORWARD_PAGE_SIZE;
  const maxRows = o.maxRows ?? FORWARD_MAX_PER_RUN;
  const result: ForwardResult = { forwarded: 0, failed: 0, skipped: 0, more: false };
  let cursor: { receivedAt: number; deliveryId: string } | null = null;
  let tried = 0;
  for (;;) {
    const limit = Math.min(pageSize, maxRows - tried);
    if (limit <= 0) {
      result.more = true;
      return result;
    }
    const { results }: D1Result<PendingRow> = await env.DB.prepare(
      `SELECT delivery_id, issue, event, change, people, pull, received_at, attempts FROM director_inbox
       WHERE repository = ? AND forwarded_at IS NULL AND skipped_at IS NULL
         AND (? IS NULL OR received_at > ? OR (received_at = ? AND delivery_id > ?))
       ORDER BY received_at, delivery_id LIMIT ?`,
    )
      .bind(
        repositoryOf(env),
        cursor?.receivedAt ?? null,
        cursor?.receivedAt ?? null,
        cursor?.receivedAt ?? null,
        cursor?.deliveryId ?? null,
        limit,
      )
      .all<PendingRow>();
    for (const row of results) {
      tried++;
      try {
        await forwardRow(env, row);
        result.forwarded++;
      } catch (error) {
        console.error("指揮へ渡し直せませんでした", row.delivery_id, error);
        if (await noteFailure(env, row, error)) result.skipped++;
        else result.failed++;
      }
    }
    if (results.length < limit) return result;
    const last: PendingRow = results[results.length - 1];
    cursor = { receivedAt: last.received_at, deliveryId: last.delivery_id };
  }
}
