/**
 * D1 に登録した起動の口（fire_ports）を、テストから置く。鍵・URL・トークンはすべて作り物
 */
import { env } from "cloudflare:workers";

import {
  type PortPlace,
  privatePortKey,
  publicPortKey,
  sealAskRoutine,
  sealClaudeKey,
  sealPort,
} from "../../../src/dispatch/port-crypto.ts";

export const STORED_TOKEN = "test-stored-token-not-real-ZQ71";
export const STORED_URL = "https://fire.invalid/stored-a";

export async function newKey(): Promise<{ privateJwk: string; publicJwk: string; keyId: string }> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSA-OAEP",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["encrypt", "decrypt"],
  )) as CryptoKeyPair;
  const privateJwk = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
  const own = await privatePortKey(privateJwk);
  return { privateJwk, publicJwk: own!.publicJwk, keyId: own!.keyId };
}

/** 管理画面の Worker がするのと同じに、公開鍵で暗号にして行を足す */
export async function register(
  publicJwk: string,
  at: PortPlace,
  given?: { url: string; token: string },
  stored: Partial<PortPlace> = {},
): Promise<void> {
  const secret = given ?? { url: STORED_URL, token: STORED_TOKEN };
  const sealed = await sealPort((await publicPortKey(publicJwk))!, at, secret);
  const row = { ...at, ...stored };
  row.repository = row.repository.toLowerCase();
  await env.DB.prepare(
    `INSERT INTO fire_ports (account, login, repository, kind, slot, label, key_id, wrapped_key,
       iv, ciphertext, token_tail, updated_at, updated_by)
     VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, 0, 'dev-a')`,
  )
    .bind(
      row.account,
      row.login,
      row.repository,
      row.kind,
      row.slot,
      sealed.keyId,
      sealed.wrappedKey,
      sealed.iv,
      sealed.ciphertext,
      secret.token.slice(-4),
    )
    .run();
}

/** Claude API のキーを、管理画面の Worker がするのと同じに、公開鍵で暗号にして足す。使う順は入れた順 */
export async function storeClaudeKeys(
  publicJwk: string,
  account: string,
  ...apiKeys: string[]
): Promise<void> {
  for (const apiKey of apiKeys) {
    const sealed = await sealClaudeKey((await publicPortKey(publicJwk))!, account, apiKey);
    await env.DB.prepare(
      `INSERT INTO claude_keys (account, rank, key_id, wrapped_key, iv, ciphertext, key_tail,
         updated_at, updated_by) VALUES (?, 1, ?, ?, ?, ?, ?, 0, 'boss')`,
    )
      .bind(
        account,
        sealed.keyId,
        sealed.wrappedKey,
        sealed.iv,
        sealed.ciphertext,
        apiKey.slice(-4),
      )
      .run();
  }
}

/** 判定用の Routine を、管理画面の Worker がするのと同じに、公開鍵で暗号にして足す */
export async function storeAskRoutine(publicJwk: string, account: string, slot = 0): Promise<void> {
  const secret = { url: STORED_URL, token: STORED_TOKEN };
  const sealed = await sealAskRoutine((await publicPortKey(publicJwk))!, account, secret);
  await env.DB.prepare(
    `INSERT INTO ask_routines (account, slot, key_id, wrapped_key, iv, ciphertext, token_tail,
       updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, 'ZQ71', 0, 'boss')`,
  )
    .bind(account, slot, sealed.keyId, sealed.wrappedKey, sealed.iv, sealed.ciphertext)
    .run();
}
