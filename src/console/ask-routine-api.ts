import { sealAskRoutine } from "../dispatch/port-crypto.ts";
import { fireHosts, isAdmin, parseAskRoutine } from "./core/ports-input.ts";
import { type ApiAnswer, keyOf, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";

/**
 * 判定用の Routine を登録する API（docs/design/console.md の「判定用の Routine」）。アカウントに 1 つで、登録と削除は、
 * 管理する人（CONSOLE_ADMINS）だけ。登録した URL とトークンは返さない（末尾だけ）
 */
const TAIL = 4;
/** 画面で扱うのは 1 つめだけ */
const SLOT = 0;

type Stored = {
  key_id: string;
  token_tail: string;
  updated_at: number;
  updated_by: string;
};
type LastAsk = { state: string; http_status: number | null; fired_at: number; expires_at: number };

/** silent: 起動したのに、期限までに答えが無かった */
const shownState = ({ state, expires_at: expiresAt }: LastAsk, now: number): string => {
  if (state === "answered" || state === "failed") return state;
  return expiresAt <= now ? "silent" : "waiting";
};

async function lastAsk(env: PortsEnv, account: string, since: number, now: number) {
  const row = await env.DB.prepare(
    `SELECT state, http_status, fired_at, expires_at FROM routine_asks
     WHERE fired_at >= ? AND lower(repository) LIKE ? ORDER BY fired_at DESC LIMIT 1`,
  )
    .bind(since, `${account}/%`)
    .first<LastAsk>();
  if (row === null) return null;
  return { state: shownState(row, now), http_status: row.http_status, fired_at: row.fired_at };
}

export async function showAskRoutine(
  env: PortsEnv,
  who: Session,
  account: string,
  now: number,
): Promise<ApiAnswer> {
  const own = await keyOf(env, account);
  const row = await env.DB.prepare(
    `SELECT key_id, token_tail, updated_at, updated_by FROM ask_routines
     WHERE account = ? AND slot = ?`,
  )
    .bind(account, SLOT)
    .first<Stored>();
  const base = { admin: isAdmin(env.CONSOLE_ADMINS, who.login), ready: own !== null };
  if (row === null) return { status: 200, body: { ...base, routine: null } };
  const { key_id: keyId, ...shown } = row;
  const last = await lastAsk(env, account, row.updated_at, now);
  return {
    status: 200,
    body: { ...base, routine: { ...shown, current: keyId === own?.keyId, last } },
  };
}

const NOT_ADMIN = "判定用の Routine を変えられるのは、管理する人だけです";

export async function saveAskRoutine(
  env: PortsEnv,
  who: Session,
  account: string,
  given: { body: unknown; now: number },
): Promise<ApiAnswer> {
  if (!isAdmin(env.CONSOLE_ADMINS, who.login)) return refuse(403, NOT_ADMIN);
  const input = parseAskRoutine(given.body, fireHosts(env.FIRE_URL_HOSTS));
  if ("problem" in input) return refuse(400, input.problem);
  const own = await keyOf(env, account);
  if (own === null) {
    return refuse(
      409,
      "このアカウントの本体の Worker が、まだ鍵を置いていません（FIRE_PORTS_PRIVATE_KEY を置いて配る）",
    );
  }
  const sealed = await sealAskRoutine(own, account, input);
  await env.DB.prepare(
    `INSERT INTO ask_routines (account, slot, key_id, wrapped_key, iv, ciphertext, token_tail,
       updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (account, slot) DO UPDATE SET key_id = excluded.key_id,
       wrapped_key = excluded.wrapped_key, iv = excluded.iv, ciphertext = excluded.ciphertext,
       token_tail = excluded.token_tail, updated_at = excluded.updated_at,
       updated_by = excluded.updated_by`,
  )
    .bind(
      account,
      SLOT,
      sealed.keyId,
      sealed.wrappedKey,
      sealed.iv,
      sealed.ciphertext,
      input.token.slice(-TAIL),
      given.now,
      who.login.toLowerCase(),
    )
    .run();
  return { status: 200, body: { saved: true } };
}

export async function removeAskRoutine(
  env: PortsEnv,
  who: Session,
  account: string,
): Promise<ApiAnswer> {
  if (!isAdmin(env.CONSOLE_ADMINS, who.login)) return refuse(403, NOT_ADMIN);
  const done = await env.DB.prepare("DELETE FROM ask_routines WHERE account = ? AND slot = ?")
    .bind(account, SLOT)
    .run();
  return { status: 200, body: { removed: done.meta.changes } };
}
