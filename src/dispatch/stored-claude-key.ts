import { openClaudeKey } from "./port-crypto.ts";
import { ownKey } from "./stored-ports.ts";

type KeyEnv = { DB: D1Database; FIRE_PORTS_PRIVATE_KEY?: string };

type Row = { key_id: string; wrapped_key: string; iv: string; ciphertext: string };

/** 管理画面で登録した Claude API のキー（docs/design/console.md）。無い・開けないときは null */
export async function claudeKeyOf(env: KeyEnv, account: string): Promise<string | null> {
  const row = await env.DB.prepare(
    "SELECT key_id, wrapped_key, iv, ciphertext FROM claude_api_keys WHERE account = ?",
  )
    .bind(account)
    .first<Row>();
  if (row === null) return null;
  const own = await ownKey(env);
  const apiKey =
    own === null || own.keyId !== row.key_id
      ? null
      : await openClaudeKey(own, account, {
          wrappedKey: row.wrapped_key,
          iv: row.iv,
          ciphertext: row.ciphertext,
        });
  if (apiKey === null)
    console.error("登録した Claude API のキーを開けません（鍵を替えたなら、登録し直してください）");
  return apiKey;
}
