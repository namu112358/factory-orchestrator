import { claudeClient, claudeStatus } from "../dispatch/claude.ts";
import { sealClaudeKey } from "../dispatch/port-crypto.ts";
import { parseClaudeKey, parseClaudeKeyId, parseClaudeKeyOrder } from "./core/claude-key-input.ts";
import { isAdmin } from "./core/ports-input.ts";
import { type ApiAnswer, keyOf, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { visible } from "./view.ts";

/**
 * Claude API のキーを登録する API（docs/design/console.md の「Claude API のキー」）。
 * キーはアカウントに複数置け、順に使う。登録・並べ替え・削除は、管理する人（CONSOLE_ADMINS）だけ。登録したキーは返さない（末尾だけ）
 */
const TAIL = 4;
const CHECK_TIMEOUT_MS = 10_000;
const RECENT_RUNS = 10;
const MAX_KEYS = 5;

const missingTable = (error: unknown): boolean =>
  error instanceof Error && error.message.includes("no such table");

const NOT_READY = "D1 のマイグレーションがまだです（docs/runbooks/deploy.md）";

/** 使う順。今、先に使うものを上に出すのでなく、決めた順のまま出し、休ませているかを添える */
async function storedKeys(env: PortsEnv, account: string, current: string | undefined) {
  const { results } = await env.DB.prepare(
    `SELECT id, key_id, key_tail, updated_at, updated_by, used_at, failure, failed_status, failed_at,
       rest_until
     FROM claude_keys WHERE account = ? ORDER BY rank, id`,
  )
    .bind(account)
    .all<{ key_id: string }>();
  return results.map(({ key_id: keyId, ...shown }) => ({ ...shown, current: keyId === current }));
}

const TABLES = { runs: "issue_label_runs", opinions: "label_reviews" };
const COLUMNS = {
  runs: `repository, issue, result, labels, added, source, model, key_tail, input_tokens,
       output_tokens, http_status, updated_at`,
  opinions: `repository, issue, run, result, refined, opinion, adopted, model, key_tail, http_status,
       updated_at`,
};

/** 画面は 1 つのリポジトリの分だけを出すので、件数はリポジトリごとに数える */
async function recent(
  env: PortsEnv,
  who: Session,
  account: string,
  kind: keyof typeof TABLES,
): Promise<unknown[]> {
  const found = await env.DB.prepare(
    `SELECT ${COLUMNS[kind]} FROM (
       SELECT *, ROW_NUMBER() OVER (PARTITION BY lower(repository) ORDER BY updated_at DESC) AS place
       FROM ${TABLES[kind]}
       WHERE lower(repository) LIKE ?1 AND ${visible("repository", { id: "?3", account: "?4" })})
     WHERE place <= ?2 ORDER BY updated_at DESC`,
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
    const keys = await storedKeys(env, account, own?.keyId);
    const runs = await recent(env, who, account, "runs");
    const opinions = await recent(env, who, account, "opinions");
    const admin = isAdmin(env.CONSOLE_ADMINS, who.login);
    return { status: 200, body: { admin, ready: own !== null, keys, runs, opinions } };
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

const inTable = async (run: () => Promise<ApiAnswer>): Promise<ApiAnswer> => {
  try {
    return await run();
  } catch (error) {
    if (missingTable(error)) return refuse(503, NOT_READY);
    throw error;
  }
};

/** 後ろに足す。同じ末尾の行は、鍵が替わって開けなくなったものだけを、順を変えずに入れ直す */
async function store(
  env: PortsEnv,
  at: { account: string; by: string; now: number },
  { apiKey, own }: Accepted,
): Promise<ApiAnswer> {
  const sealed = await sealClaudeKey(own, at.account, apiKey);
  const done = await env.DB.prepare(
    `INSERT INTO claude_keys (account, rank, key_id, wrapped_key, iv, ciphertext, key_tail,
       updated_at, updated_by)
     SELECT ?1, (SELECT COALESCE(MAX(rank), 0) + 1 FROM claude_keys WHERE account = ?1), ?2, ?3, ?4,
       ?5, ?6, ?7, ?8
     WHERE (SELECT COUNT(*) FROM claude_keys WHERE account = ?1 AND key_tail <> ?6) < ?9
     ON CONFLICT (account, key_tail) DO UPDATE SET key_id = excluded.key_id,
       wrapped_key = excluded.wrapped_key, iv = excluded.iv, ciphertext = excluded.ciphertext,
       updated_at = excluded.updated_at, updated_by = excluded.updated_by, used_at = NULL,
       failure = NULL, failed_status = NULL, failed_at = NULL, rest_until = NULL
       WHERE claude_keys.key_id <> excluded.key_id`,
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
      MAX_KEYS,
    )
    .run();
  return done.meta.changes > 0
    ? { status: 200, body: { saved: true } }
    : refuse(409, `同じ末尾のキーがもう登録されているか、${MAX_KEYS} つまでの上限に達しています`);
}

async function putFirst(env: PortsEnv, account: string, id: number): Promise<ApiAnswer> {
  const done = await env.DB.prepare(
    `UPDATE claude_keys SET rank = (SELECT MIN(rank) - 1 FROM claude_keys WHERE account = ?1)
     WHERE account = ?1 AND id = ?2`,
  )
    .bind(account, id)
    .run();
  return { status: 200, body: { changed: done.meta.changes } };
}

/** キーを足すか（key）、もう登録したキーを 1 番めにする（first） */
export async function changeClaudeKeys(
  env: PortsEnv,
  who: Session,
  account: string,
  given: Given,
): Promise<ApiAnswer> {
  if (!isAdmin(env.CONSOLE_ADMINS, who.login)) {
    return refuse(403, "Claude API のキーを登録できるのは、アカウントを管理する人だけです");
  }
  const first = parseClaudeKeyOrder(given.body);
  if (first !== null) return inTable(() => putFirst(env, account, first));
  const accepted = await accept(env, account, given);
  if ("refused" in accepted) return accepted.refused;
  const at = { account, by: who.login.toLowerCase(), now: given.now };
  return inTable(() => store(env, at, accepted));
}

export async function removeClaudeKey(
  env: PortsEnv,
  who: Session,
  account: string,
  body: unknown,
): Promise<ApiAnswer> {
  if (!isAdmin(env.CONSOLE_ADMINS, who.login)) {
    return refuse(403, "Claude API のキーを消せるのは、アカウントを管理する人だけです");
  }
  const id = parseClaudeKeyId(body);
  if (id === null) return refuse(400, "消すキーの指定の形が合いません");
  return await inTable(async () => {
    // 1 つだけ置けたころの表にも、暗号文を残さない
    const [, done] = await env.DB.batch([
      env.DB.prepare(
        `DELETE FROM claude_api_keys WHERE account = ?1
           AND key_tail = (SELECT key_tail FROM claude_keys WHERE account = ?1 AND id = ?2)`,
      ).bind(account, id),
      env.DB.prepare("DELETE FROM claude_keys WHERE account = ? AND id = ?").bind(account, id),
    ]);
    return { status: 200, body: { removed: done?.meta.changes ?? 0 } };
  });
}
