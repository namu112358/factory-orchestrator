import { claudeErrorOf } from "./claude.ts";
import { type KeyTrouble, keyTrouble, waitsFor } from "./core/claude-keys.ts";
import { openClaudeKey } from "./port-crypto.ts";
import { ownKey } from "./stored-ports.ts";

type KeyEnv = { DB: D1Database; FIRE_PORTS_PRIVATE_KEY?: string };

type Row = {
  id: number;
  key_id: string;
  wrapped_key: string;
  iv: string;
  ciphertext: string;
  key_tail: string;
  unsure: number;
};

/** unsure: 休ませているか、最後に、時間がたてば戻る回数の上限のほかで断られた（月の上限・残高不足・無効なキーは、休みが明けても続くことが多い） */
export type ClaudeKey = { id: number; apiKey: string; tail: string; unsure: boolean };

/**
 * 管理画面で登録した Claude API のキーを、使う順に返す（docs/design/console.md）。開けないものは除く。
 * 休ませているキーも、ほかが使えないときのために、後ろに残す
 */
export async function claudeKeysOf(
  env: KeyEnv,
  account: string,
  now: number,
): Promise<ClaudeKey[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, key_id, wrapped_key, iv, ciphertext, key_tail,
       COALESCE(rest_until, 0) > ?2 OR COALESCE(failure, 'rate-limited') <> 'rate-limited' AS unsure
     FROM claude_keys WHERE account = ?1 ORDER BY COALESCE(rest_until, 0) > ?2, rank, id`,
  )
    .bind(account, now)
    .all<Row>();
  if (results.length === 0) return [];
  const own = await ownKey(env);
  const keys: ClaudeKey[] = [];
  for (const row of results) {
    const apiKey =
      own === null || own.keyId !== row.key_id
        ? null
        : await openClaudeKey(own, account, {
            wrappedKey: row.wrapped_key,
            iv: row.iv,
            ciphertext: row.ciphertext,
          });
    if (apiKey === null)
      console.error(
        "登録した Claude API のキーを開けません（鍵を替えたなら、登録し直してください）",
      );
    else keys.push({ id: row.id, apiKey, tail: row.key_tail, unsure: row.unsure === 1 });
  }
  return keys;
}

type At = { env: KeyEnv; now: number };

/** 記録できなくても、答えは使う */
async function noteSafely(statement: D1PreparedStatement): Promise<void> {
  try {
    await statement.run();
  } catch (error) {
    console.error("Claude API のキーの状態を D1 に書けませんでした", error);
  }
}

const noteUsed = ({ env, now }: At, { id }: ClaudeKey): Promise<void> =>
  noteSafely(
    env.DB.prepare(
      `UPDATE claude_keys SET used_at = ?, failure = NULL, failed_status = NULL, failed_at = NULL,
         rest_until = NULL WHERE id = ?`,
    ).bind(now, id),
  );

type Failed = { key: ClaudeKey; error: unknown; trouble: KeyTrouble };

const noteFailed = ({ env, now }: At, { key, error, trouble }: Failed): Promise<void> =>
  noteSafely(
    env.DB.prepare(
      "UPDATE claude_keys SET failure = ?, failed_status = ?, failed_at = ?, rest_until = ? WHERE id = ?",
    ).bind(trouble.failure, claudeErrorOf(error).status, now, now + trouble.restMs, key.id),
  );

/** 問いの誤りかもしれないものは、ほかのキーで通ったときだけ、キーのせいにする */
const noteFailures = async (at: At, failures: Failed[], answered: boolean): Promise<void> => {
  for (const failed of failures)
    if (answered || failed.trouble.failure !== "refused") await noteFailed(at, failed);
};

/**
 * 順にキーを試し、最初に返った答えと、そのキーの末尾を返す。どれも駄目なら、その誤りを投げる。
 * どのキーでも同じ失敗では、次を試さない
 */
export async function withClaudeKeys<T>(
  at: At,
  keys: readonly ClaudeKey[],
  ask: (apiKey: string) => Promise<T>,
): Promise<{ reply: T; keyTail: string }> {
  const failures: Failed[] = [];
  for (const key of keys) {
    try {
      const reply = await ask(key.apiKey);
      await noteUsed(at, key);
      await noteFailures(at, failures, true);
      return { reply, keyTail: key.tail };
    } catch (error) {
      const trouble = keyTrouble(claudeErrorOf(error));
      if (trouble === null) {
        await noteFailures(at, failures, false);
        throw error;
      }
      failures.push({ key, error, trouble });
    }
  }
  await noteFailures(at, failures, false);
  throw (failures.find(({ trouble }) => waitsFor(trouble)) ?? failures[0])?.error;
}
