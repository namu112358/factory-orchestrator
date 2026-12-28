import {
  afterForwardFailure,
  errorMessage,
  FORWARD_MAX_PER_RUN,
  FORWARD_PAGE_SIZE,
  isMissingMethodError,
  MISSING_METHOD_RETRIES,
  MISSING_METHOD_RETRY_WAIT_MS,
} from "../d1/core/retry.ts";
import { type RecordStatement } from "../director/contract.ts";
import type { People } from "../flow/core/person.ts";
import type { TurnEvent } from "../flow/core/types.ts";
import type { PrFact } from "../github/core/pulls.ts";
import { repositoryOf } from "../repository/repository.ts";
import { directorOf } from "../repository/scope.ts";

type InboxRow = {
  delivery_id: string;
  issue: number;
  event: string;
  people?: string | null;
  pull: string | null;
  received_at: number;
};

/**
 * event が null の行は、事実だけを渡す（番の出来事にならない出来事。issue は、引けなければ 0）
 */
export type InboxInput = {
  issue: number;
  event: TurnEvent | null;
  /** 回の持ち主を決める材料（src/flow/core/person.ts） */
  people?: People;
  pull?: PrFact;
  /**
   * 土台のブランチが進んだ（src/github/core/github.ts の baseAdvanced）。受け箱には残さない（受け箱から渡し直すのは毎時の
   * Cron で、同じ毎時の突き合わせが、レビュー待ち・Approve 待ちの Issue を見直すので）
   */
  baseMoved?: true;
};

/**
 * 受け箱（`director_inbox`）に、オーケストレーターへ渡す出来事を入れる文。受け口がオーケストレーターへ直に渡せなかったときだけ入れる
 * （毎時の Cron が渡し直す）
 */
export function inboxStatement(
  env: Env,
  deliveryId: string,
  input: InboxInput,
  receivedAt: number,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO director_inbox (delivery_id, issue, event, people, pull, received_at, repository)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (repository, delivery_id) DO NOTHING`,
  ).bind(
    deliveryId,
    input.issue,
    JSON.stringify(input.event),
    input.people ? JSON.stringify(input.people) : null,
    input.pull ? JSON.stringify(input.pull) : null,
    receivedAt,
    repositoryOf(env),
  );
}

export function prepareRecord(db: D1Database, s: RecordStatement): D1PreparedStatement {
  return db.prepare(s.sql).bind(...s.params);
}

/**
 * 番に関わらない記録を D1 に書く。書けなければオーケストレーターの送り待ちに積む（D1 が戻ったら書く）。どちらもできなくても、
 * 受け口は落とさない（what はログに出す名前）
 */
export async function keepAside(
  env: Env,
  statement: RecordStatement,
  what: string,
  delivery: string,
): Promise<void> {
  try {
    await prepareRecord(env.DB, statement).run();
  } catch (error) {
    console.error(`${what}を D1 に書けないので、送り待ちに積みます`, delivery, error);
    try {
      await directorOf(env).defer([statement]);
    } catch (deferError) {
      console.error(`${what}を D1 にも送り待ちにも残せませんでした`, delivery, deferError);
    }
  }
}

/**
 * duplicate: オーケストレーターが前に受けていた（同じ配送の ID）・inbox: オーケストレーターに届かず、D1 の受け箱に入れた（毎時の Cron が渡し直す）・
 * failed: どちらもできなかった
 */
export type Handover = "delivered" | "duplicate" | "inbox" | "failed";

/** 待つ（テストで差し替える） */
export type Sleep = (ms: number) => Promise<void>;

const sleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** receive に渡す中身。people・pull・baseMoved は、あるときだけキーを付ける */
function deliveryOf(deliveryId: string, input: InboxInput, receivedAt: number) {
  return {
    deliveryId,
    issue: input.issue,
    event: input.event,
    ...(input.people ? { people: input.people } : {}),
    ...(input.pull ? { pull: input.pull } : {}),
    ...(input.baseMoved ? { baseMoved: true as const } : {}),
    receivedAt,
  };
}

/**
 * オーケストレーターが「関数が無い」で落ちたら（配り直しの直後に、オーケストレーターが前の版のまま動いている）、決まった回数
 * （src/d1/core/retry.ts の MISSING_METHOD_RETRIES）だけ少し待ってやり直す。ほかの誤りは、やり直さない。
 * 届かなければ null
 */
async function receiveWithRetry(
  env: Env,
  delivery: ReturnType<typeof deliveryOf>,
  wait: Sleep,
): Promise<"delivered" | "duplicate" | null> {
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await directorOf(env).receive(delivery);
      return result.duplicate ? "duplicate" : "delivered";
    } catch (error) {
      if (!isMissingMethodError(errorMessage(error)) || attempt >= MISSING_METHOD_RETRIES) {
        console.error("オーケストレーターへ渡せませんでした", delivery.deliveryId, error);
        return null;
      }
      console.warn(
        "オーケストレーターに関数が無いので、待ってやり直します",
        delivery.deliveryId,
        attempt + 1,
      );
      await wait(MISSING_METHOD_RETRY_WAIT_MS);
    }
  }
}

/** オーケストレーターに届かなかった出来事を、受け箱に残す（毎時の Cron が渡し直す） */
async function keepInInbox(
  env: Env,
  deliveryId: string,
  input: InboxInput,
  receivedAt: number,
): Promise<"inbox" | "failed"> {
  try {
    await inboxStatement(env, deliveryId, input, receivedAt).run();
    return "inbox";
  } catch (error) {
    console.error("オーケストレーターへ渡せず、受け箱にも入れられませんでした", deliveryId, error);
    return "failed";
  }
}

/**
 * 出来事をオーケストレーターへ直に渡す（D1 に書けなくても渡る）。重複は、オーケストレーターが配送の ID で捨てる。
 * オーケストレーターに届かなければ、D1 の受け箱に入れ、毎時の Cron が渡し直す（D1 にも書けなければ failed）。
 * o.sleep: テストで実時間を待たないために差し替える
 */
export async function handOver(
  env: Env,
  deliveryId: string,
  input: InboxInput,
  receivedAt: number,
  o: { sleep?: Sleep } = {},
): Promise<Handover> {
  const delivery = deliveryOf(deliveryId, input, receivedAt);
  const received = await receiveWithRetry(env, delivery, o.sleep ?? sleep);
  return received ?? (await keepInInbox(env, deliveryId, input, receivedAt));
}

/** 渡せた印を付ける。D1 に書けなくても渡せたことにする（印が無ければ次の Cron が渡し直し、オーケストレーターが重複として捨てる） */
async function markForwarded(env: Env, deliveryId: string): Promise<void> {
  try {
    await env.DB.prepare(
      "UPDATE director_inbox SET forwarded_at = ? WHERE repository = ? AND delivery_id = ?",
    )
      .bind(Date.now(), repositoryOf(env), deliveryId)
      .run();
  } catch (error) {
    console.error("受け箱に渡せた印を付けられませんでした", deliveryId, error);
  }
}

async function forwardRow(env: Env, row: InboxRow): Promise<void> {
  await directorOf(env).receive({
    deliveryId: row.delivery_id,
    issue: row.issue,
    event: JSON.parse(row.event) as TurnEvent | null,
    ...(row.people ? { people: JSON.parse(row.people) as People } : {}),
    ...(row.pull === null ? {} : { pull: JSON.parse(row.pull) as PrFact }),
    receivedAt: row.received_at,
  });
  await markForwarded(env, row.delivery_id);
}

/** failed: 次の回に試す・skipped: 失敗が続いて飛ばした・more: 上限で止め、残りがある */
export type ForwardResult = { forwarded: number; failed: number; skipped: number; more: boolean };

type PendingRow = InboxRow & { attempts: number };

/**
 * 渡すのに失敗した回数を 1 つ上げ、決まった回数（src/d1/core/retry.ts）に達したら飛ばした印を付ける。飛ばしたら true。
 * D1 に書けなければ数えない（飛ばさない。次の回にまた渡す）
 */
async function noteFailure(env: Env, row: PendingRow, error: unknown): Promise<boolean> {
  const next = afterForwardFailure(row.attempts);
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 200);
  try {
    await env.DB.prepare(
      `UPDATE director_inbox SET attempts = ?, last_error = ?, skipped_at = ?
       WHERE repository = ? AND delivery_id = ? AND forwarded_at IS NULL`,
    )
      .bind(
        next.attempts,
        message,
        next.skip ? Date.now() : null,
        repositoryOf(env),
        row.delivery_id,
      )
      .run();
  } catch (dbError) {
    console.error("受け箱に渡せなかった回数を書けませんでした", row.delivery_id, dbError);
    return false;
  }
  return next.skip;
}

/** 前のページの最後の行。received_at は重なるので、delivery_id と組で位置を決める */
type PendingCursor = { receivedAt: number; deliveryId: string };

async function readPending(
  env: Env,
  cursor: PendingCursor | null,
  limit: number,
): Promise<PendingRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT delivery_id, issue, event, people, pull, received_at, attempts FROM director_inbox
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
  return results;
}

/** 1 行を渡す。渡せなければ失敗の回数を数える（投げない。続く行を止めないため） */
async function tryForward(env: Env, row: PendingRow): Promise<"forwarded" | "failed" | "skipped"> {
  try {
    await forwardRow(env, row);
    return "forwarded";
  } catch (error) {
    console.error("オーケストレーターへ渡し直せませんでした", row.delivery_id, error);
    return (await noteFailure(env, row, error)) ? "skipped" : "failed";
  }
}

/**
 * まだオーケストレーターに渡していない出来事を、受けた順に渡す（毎時の Cron から呼ぶ）。D1 を別のリポジトリの Worker と共有するので、
 * 自分のリポジトリ（GITHUB_REPOSITORY）の行だけを渡す。
 * 1 つ渡せなくても止めずに次へ進む（オーケストレーターは古い出来事を捨てるので、順が入れ替わっても番は巻き戻らない）。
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
  let cursor: PendingCursor | null = null;
  let tried = 0;
  for (;;) {
    const limit = Math.min(pageSize, maxRows - tried);
    if (limit <= 0) {
      result.more = true;
      return result;
    }
    const results = await readPending(env, cursor, limit);
    for (const row of results) {
      tried++;
      result[await tryForward(env, row)]++;
    }
    if (results.length < limit) return result;
    const last = results.at(-1)!;
    cursor = { receivedAt: last.received_at, deliveryId: last.delivery_id };
  }
}

/**
 * forwardPending を呼び、落ちても（受け箱を読めないなど）例外を投げない（毎時の Cron が、続く突き合わせを止めないため）。
 * 落ちたら、渡せた数を 0 として返す
 */
export async function forwardPendingSafely(env: Env): Promise<ForwardResult> {
  try {
    return await forwardPending(env);
  } catch (error) {
    console.error("受け箱の出来事を渡し直せませんでした", error);
    return { forwarded: 0, failed: 0, skipped: 0, more: false };
  }
}
