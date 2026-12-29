import { repositoryOf } from "../repository/repository.ts";
import { sha256 } from "./claim-store.ts";
import type { RoutinePort } from "./core/port-shapes.ts";
import type { AskKind } from "./core/routine-ask.ts";
import type { Deps } from "./deps.ts";
import { openAskRoutine } from "./port-crypto.ts";
import { ownKey } from "./stored-ports.ts";

/** 判定用の Routine の登録（ask_routines）と、頼みの記録（routine_asks） */

type RoutineRow = { key_id: string; wrapped_key: string; iv: string; ciphertext: string };

/** 登録した Routine を、試す順に。開けないものは除く */
export async function askRoutinesOf(
  env: { DB: D1Database; FIRE_PORTS_PRIVATE_KEY?: string },
  account: string,
): Promise<RoutinePort[]> {
  const { results } = await env.DB.prepare(
    `SELECT key_id, wrapped_key, iv, ciphertext FROM ask_routines WHERE account = ? ORDER BY slot`,
  )
    .bind(account)
    .all<RoutineRow>();
  if (results.length === 0) return [];
  const own = await ownKey(env);
  const routines: RoutinePort[] = [];
  for (const row of results) {
    const sealed = { wrappedKey: row.wrapped_key, iv: row.iv, ciphertext: row.ciphertext };
    const routine = own?.keyId === row.key_id ? await openAskRoutine(own, account, sealed) : null;
    if (routine === null)
      console.error(
        "登録した判定用の Routine を開けません（鍵を替えたなら、登録し直してください）",
      );
    else routines.push(routine);
  }
  return routines;
}

export type Asked = { kind: AskKind; subject: string };

type NewAsk = { id: string; tokenHash: string; context: object; now: number; expiresAt: number };

/**
 * 頼みの行を、起動の前に置く。前に頼んだ同じ判定があれば、期限が過ぎていて、起動の回数が maxFires より少ないときだけ、
 * 新しい札で置き直す。置けたら起動の回数、置けなければ null（起動しない）
 */
export async function openAsk(
  env: Env,
  { kind, subject }: Asked,
  ask: NewAsk & { maxFires: number },
): Promise<number | null> {
  const row = await env.DB.prepare(
    `INSERT INTO routine_asks (id, repository, kind, subject, state, token_hash, fired_at,
       expires_at, context) VALUES (?1, ?2, ?3, ?4, 'calling', ?5, ?6, ?7, ?8)
     ON CONFLICT (repository, kind, subject) DO UPDATE SET id = excluded.id, state = 'calling',
       token_hash = excluded.token_hash, fired_at = excluded.fired_at,
       expires_at = excluded.expires_at, context = excluded.context, fires = fires + 1,
       http_status = NULL, reads = 0, read_chars = 0, claimed_at = NULL
     WHERE routine_asks.state <> 'answered' AND routine_asks.expires_at <= ?6
       AND routine_asks.fires < ?9
     RETURNING fires`,
  )
    .bind(
      ask.id,
      repositoryOf(env),
      kind,
      subject,
      ask.tokenHash,
      ask.now,
      ask.expiresAt,
      JSON.stringify(ask.context),
      ask.maxFires,
    )
    .first<{ fires: number }>();
  return row?.fires ?? null;
}

/** 前に頼んだ判定の期限。過ぎていれば、もう待たない */
export async function askExpiry(env: Env, { kind, subject }: Asked): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT expires_at FROM routine_asks WHERE repository = ? AND kind = ? AND subject = ?",
  )
    .bind(repositoryOf(env), kind, subject)
    .first<{ expires_at: number }>();
  return row?.expires_at ?? 0;
}

/** 起動の答えより先にセッションが動き始めることがあるので、先へ進んだ状態は戻さない */
export async function noteFired(env: Env, id: string, httpStatus: number): Promise<void> {
  await env.DB.prepare(
    `UPDATE routine_asks SET http_status = ?,
       state = CASE state WHEN 'calling' THEN 'fired' ELSE state END WHERE id = ?`,
  )
    .bind(httpStatus, id)
    .run();
}

/** 答えの届かなかった起動でセッションができていても、札を効かなくして、次の判定と重ねない */
export async function noteFireFailed(
  env: Env,
  id: string,
  { httpStatus, now }: { httpStatus: number | null; now: number },
): Promise<void> {
  await env.DB.prepare(
    "UPDATE routine_asks SET state = 'failed', http_status = ?, expires_at = ? WHERE id = ?",
  )
    .bind(httpStatus, now, id)
    .run();
}

export type Ask = {
  id: string;
  kind: string;
  state: string;
  context: unknown;
  reads: number;
  readChars: number;
  firedAt: number;
};

export type AskAt = { env: Env; d: Deps };

/** 種類ごとの受け手（ask-endpoints.ts が呼ぶ） */
export type AskHandler = {
  /** guide: 手順の文・material: 判定の材料・context: 答えを受けるのに要るもの。もう判定が要らなければ null */
  claim: (
    at: AskAt,
    ask: Ask,
  ) => Promise<{ guide: string; material: object; context: object } | null>;
  file: (at: AskAt, ask: Ask, path: unknown) => Promise<{ content: string } | { problem: string }>;
  /** 答えの形が合わなければ false */
  answer: (at: AskAt, ask: Ask, answer: unknown) => Promise<boolean>;
};

type AskRow = Omit<Ask, "context"> & { context: string; tokenHash: string; expiresAt: number };

/** 札で、頼みを引く。答えた後の呼び直しも通す（答えが届かずに送り直したとき） */
export async function askByToken(
  env: Env,
  { id, token, now }: { id: string; token: string; now: number },
): Promise<Ask | "bad-key" | "expired"> {
  const row = await env.DB.prepare(
    `SELECT id, kind, state, context, reads, read_chars AS readChars, fired_at AS firedAt,
       token_hash AS tokenHash, expires_at AS expiresAt
     FROM routine_asks WHERE id = ? AND repository = ?`,
  )
    .bind(id, repositoryOf(env))
    .first<AskRow>();
  if (row === null) return "bad-key";
  const given = await sha256(token);
  if (!crypto.subtle.timingSafeEqual(Uint8Array.fromHex(row.tokenHash), given)) return "bad-key";
  if (row.expiresAt <= now) return "expired";
  const { tokenHash: _, expiresAt: __, context, ...ask } = row;
  return { ...ask, context: JSON.parse(context) as unknown };
}

export async function noteClaimed(
  env: Env,
  id: string,
  { context, now }: { context: object; now: number },
): Promise<void> {
  await env.DB.prepare(
    `UPDATE routine_asks SET state = 'claimed', context = ?, claimed_at = COALESCE(claimed_at, ?)
     WHERE id = ? AND state <> 'answered'`,
  )
    .bind(JSON.stringify(context), now, id)
    .run();
}

export async function noteAnswered(env: Env, id: string, now: number): Promise<void> {
  await env.DB.prepare("UPDATE routine_asks SET state = 'answered', answered_at = ? WHERE id = ?")
    .bind(now, id)
    .run();
}

/** 読む 1 回分を取る。使い切っていれば false */
export async function takeRead(env: Env, id: string, limit: number): Promise<boolean> {
  const { meta } = await env.DB.prepare(
    "UPDATE routine_asks SET reads = reads + 1 WHERE id = ? AND reads < ?",
  )
    .bind(id, limit)
    .run();
  return meta.changes > 0;
}

/** 渡す文字数を足す。足すと上限を超えるなら、足さずに false（同時に読んでも超えないように、1 つの文で比べて足す） */
export async function takeReadChars(
  env: Env,
  id: string,
  { chars, limit }: { chars: number; limit: number },
): Promise<boolean> {
  const { meta } = await env.DB.prepare(
    "UPDATE routine_asks SET read_chars = read_chars + ?1 WHERE id = ?2 AND read_chars + ?1 <= ?3",
  )
    .bind(chars, id, limit)
    .run();
  return meta.changes > 0;
}
