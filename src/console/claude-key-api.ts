import { claudeClient, claudeStatus } from "../dispatch/claude.ts";
import { sealClaudeKey } from "../dispatch/port-crypto.ts";
import { parseClaudeKey } from "./core/claude-key-input.ts";
import { isAdmin } from "./core/ports-input.ts";
import { type ApiAnswer, keyOf, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { visible } from "./view.ts";

/**
 * Claude API のキーを登録する API（docs/design/console.md の「Claude API のキー」）。
 * キーはアカウントに 1 つ。登録・差し替え・削除は、管理する人（CONSOLE_ADMINS）だけ。登録したキーは返さない（末尾だけ）
 */
const TAIL = 4;
const CHECK_TIMEOUT_MS = 10_000;
const RECENT_RUNS = 10;

type Stored = { key_id: string; key_tail: string; updated_at: number; updated_by: string };

const missingTable = (error: unknown): boolean =>
  error instanceof Error && error.message.includes("no such table");

const NOT_READY = "D1 のマイグレーションがまだです（docs/runbooks/deploy.md）";

async function storedKey(env: PortsEnv, account: string, current: string | undefined) {
  const row = await env.DB.prepare(
    "SELECT key_id, key_tail, updated_at, updated_by FROM claude_api_keys WHERE account = ?",
  )
    .bind(account)
    .first<Stored>();
  if (row === null) return null;
  const { key_id: keyId, ...shown } = row;
  return { ...shown, current: keyId === current };
}

const RECENT = {
  runs: `SELECT repository, issue, result, labels, added, model, input_tokens, output_tokens,
       http_status, updated_at
     FROM issue_label_runs`,
  opinions: `SELECT repository, issue, run, result, refined, opinion, adopted, model, http_status,
       updated_at
     FROM label_reviews`,
};

async function recent(
  env: PortsEnv,
  who: Session,
  account: string,
  kind: keyof typeof RECENT,
): Promise<unknown[]> {
  const found = await env.DB.prepare(
    `${RECENT[kind]}
     WHERE lower(repository) LIKE ?1 AND ${visible("repository", { id: "?3", account: "?4" })}
     ORDER BY updated_at DESC LIMIT ?2`,
  )
    .bind(`${account}/%`, RECENT_RUNS, who.view, account)
    .all();
  return found.results;
}

export async function showClaudeKey(
  env: PortsEnv,
  who: Session,
  account: string,
): Promise<ApiAnswer> {
  const own = await keyOf(env, account);
  try {
    const key = await storedKey(env, account, own?.keyId);
    const runs = await recent(env, who, account, "runs");
    const opinions = await recent(env, who, account, "opinions");
    const admin = isAdmin(env.CONSOLE_ADMINS, who.login);
    return { status: 200, body: { admin, ready: own !== null, key, runs, opinions } };
  } catch (error) {
    if (missingTable(error)) return refuse(503, NOT_READY);
    throw error;
  }
}

/** キーが通るかを、費用のかからないモデルの一覧で確かめる。通らない理由の文を返す（通れば null） */
async function keyProblem(apiKey: string, fetcher: typeof fetch): Promise<ApiAnswer | null> {
  try {
    await claudeClient(apiKey, fetcher, CHECK_TIMEOUT_MS).models.list({ limit: 1 });
    return null;
  } catch (error) {
    const status = claudeStatus(error);
    if (status === 401 || status === 403) return refuse(400, "Claude API が、このキーを断りました");
    return refuse(502, "Claude API でキーを確かめられませんでした。時間をおいてやり直してください");
  }
}

type Given = { body: unknown; now: number; fetch: typeof fetch };
type Accepted = { apiKey: string; own: NonNullable<Awaited<ReturnType<typeof keyOf>>> };

/** 登録してよいキーか。Claude API に聞くのは、ほかの確かめが済んでから（断る要求で、外へ出さない） */
async function accept(
  env: PortsEnv,
  account: string,
  given: Given,
): Promise<Accepted | { refused: ApiAnswer }> {
  const apiKey = parseClaudeKey(given.body);
  if (apiKey === null) return { refused: refuse(400, "Claude API のキーの形が合いません") };
  const own = await keyOf(env, account);
  if (own === null) {
    const error =
      "このアカウントの本体の Worker が、まだ鍵を置いていません（FIRE_PORTS_PRIVATE_KEY を置いて配る）";
    return { refused: refuse(409, error) };
  }
  const refused = await keyProblem(apiKey, given.fetch);
  return refused === null ? { apiKey, own } : { refused };
}

async function store(
  env: PortsEnv,
  at: { account: string; by: string; now: number },
  { apiKey, own }: Accepted,
): Promise<ApiAnswer> {
  const sealed = await sealClaudeKey(own, at.account, apiKey);
  try {
    await env.DB.prepare(
      `INSERT INTO claude_api_keys (account, key_id, wrapped_key, iv, ciphertext, key_tail,
         updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (account) DO UPDATE SET key_id = excluded.key_id,
         wrapped_key = excluded.wrapped_key, iv = excluded.iv, ciphertext = excluded.ciphertext,
         key_tail = excluded.key_tail, updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
    )
      .bind(
        at.account,
        sealed.keyId,
        sealed.wrappedKey,
        sealed.iv,
        sealed.ciphertext,
        apiKey.slice(-TAIL),
        at.now,
        at.by,
      )
      .run();
  } catch (error) {
    if (missingTable(error)) return refuse(503, NOT_READY);
    throw error;
  }
  return { status: 200, body: { saved: true } };
}

export async function registerClaudeKey(
  env: PortsEnv,
  who: Session,
  account: string,
  given: Given,
): Promise<ApiAnswer> {
  if (!isAdmin(env.CONSOLE_ADMINS, who.login)) {
    return refuse(403, "Claude API のキーを登録できるのは、管理する人だけです");
  }
  const accepted = await accept(env, account, given);
  if ("refused" in accepted) return accepted.refused;
  return store(env, { account, by: who.login.toLowerCase(), now: given.now }, accepted);
}

export async function removeClaudeKey(
  env: PortsEnv,
  who: Session,
  account: string,
): Promise<ApiAnswer> {
  if (!isAdmin(env.CONSOLE_ADMINS, who.login)) {
    return refuse(403, "Claude API のキーを消せるのは、管理する人だけです");
  }
  try {
    const done = await env.DB.prepare("DELETE FROM claude_api_keys WHERE account = ?")
      .bind(account)
      .run();
    return { status: 200, body: { removed: done.meta.changes } };
  } catch (error) {
    if (missingTable(error)) return refuse(503, NOT_READY);
    throw error;
  }
}
