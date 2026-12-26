import { publicPortKey, sealApp } from "../dispatch/port-crypto.ts";
import type { AppClient } from "./core/app-clients.ts";

/**
 * 管理画面から作った GitHub App を D1（github_apps）に置く・読む（docs/design/console.md の「GitHub App を作る」）。
 * 秘密鍵と Webhook の秘密の値は、本体の Worker の公開鍵で暗号にする（管理画面は、書いた後は読めない）。
 * Client secret は、人のログインで管理画面が使うので、管理画面の鍵（CONSOLE_SESSION_KEY から作る）で暗号にする
 */
type AppStoreEnv = { DB: D1Database };

export type CreatedApp = {
  id: number;
  slug: string;
  pem: string;
  webhookSecret: string;
  clientId: string;
  clientSecret: string;
};

const utf8 = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);

/** 控えの署名に使う鍵をそのまま暗号に使わない（使い道ごとに鍵を分ける） */
async function clientKey(sessionKey: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", utf8(sessionKey), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: utf8("github-app-client") },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

const bound = (account: string, clientId: string): Uint8Array<ArrayBuffer> =>
  utf8(JSON.stringify(["github-app-client", account, clientId]));

export async function workerKeyOf(env: AppStoreEnv, account: string) {
  const row = await env.DB.prepare("SELECT public_jwk FROM fire_port_keys WHERE account = ?")
    .bind(account)
    .first<{ public_jwk: string }>();
  return row === null ? null : publicPortKey(row.public_jwk);
}

/** もう置いてある App の名前（無ければ null）。表がまだ無い D1 では投げる */
export async function storedSlug(env: AppStoreEnv, account: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT slug FROM github_apps WHERE account = ?")
    .bind(account)
    .first<{ slug: string }>();
  return row?.slug ?? null;
}

type Place = { account: string; by: string; now: number; sessionKey: string };

/** 本体の Worker の公開鍵が無ければ false（置かない） */
export async function storeApp(env: AppStoreEnv, at: Place, app: CreatedApp): Promise<boolean> {
  const to = await workerKeyOf(env, at.account);
  if (to === null) return false;
  const sealed = await sealApp(
    to,
    { account: at.account, appId: app.id },
    { pem: app.pem, webhookSecret: app.webhookSecret },
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const secret = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: bound(at.account, app.clientId) },
    await clientKey(at.sessionKey),
    utf8(app.clientSecret),
  );
  await env.DB.prepare(
    `INSERT INTO github_apps (account, app_id, slug, key_id, wrapped_key, iv, ciphertext,
       client_id, client_secret_iv, client_secret_ciphertext, updated_at, updated_by)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
     ON CONFLICT (account) DO UPDATE SET app_id = excluded.app_id, slug = excluded.slug,
       key_id = excluded.key_id, wrapped_key = excluded.wrapped_key, iv = excluded.iv,
       ciphertext = excluded.ciphertext, client_id = excluded.client_id,
       client_secret_iv = excluded.client_secret_iv,
       client_secret_ciphertext = excluded.client_secret_ciphertext,
       updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
  )
    .bind(
      at.account,
      app.id,
      app.slug,
      sealed.keyId,
      sealed.wrappedKey,
      sealed.iv,
      sealed.ciphertext,
      app.clientId,
      iv.toBase64(),
      new Uint8Array(secret).toBase64(),
      at.now,
      at.by,
    )
    .run();
  return true;
}

type ClientRow = { client_id: string; client_secret_iv: string; client_secret_ciphertext: string };

/** そのアカウントの App で人がログインするための値。行が無い・開けない・表がまだ無いなら null */
export async function clientOf(
  env: AppStoreEnv,
  account: string,
  sessionKey: string,
): Promise<AppClient | null> {
  try {
    const row = await env.DB.prepare(
      "SELECT client_id, client_secret_iv, client_secret_ciphertext FROM github_apps WHERE account = ?",
    )
      .bind(account)
      .first<ClientRow>();
    if (row === null) return null;
    const plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: Uint8Array.fromBase64(row.client_secret_iv),
        additionalData: bound(account, row.client_id),
      },
      await clientKey(sessionKey),
      Uint8Array.fromBase64(row.client_secret_ciphertext),
    );
    return {
      GITHUB_APP_CLIENT_ID: row.client_id,
      GITHUB_APP_CLIENT_SECRET: new TextDecoder().decode(plain),
    };
  } catch (error) {
    console.error("アカウントの App のログインの値を読めませんでした", error);
    return null;
  }
}

type ListedApp = {
  account: string;
  app_id: number;
  slug: string;
  updated_at: number;
  updated_by: string;
};

/** 画面に出す、作った App の一覧（秘密の値は入れない） */
export async function listApps(env: AppStoreEnv): Promise<ListedApp[]> {
  try {
    const found = await env.DB.prepare(
      "SELECT account, app_id, slug, updated_at, updated_by FROM github_apps ORDER BY account",
    ).all<ListedApp>();
    return found.results;
  } catch {
    return [];
  }
}
