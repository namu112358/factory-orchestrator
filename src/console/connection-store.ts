import {
  type ConnectionSecrets,
  type PortKey,
  sealConnection,
  type Service,
} from "../dispatch/port-crypto.ts";
import { type ApiAnswer, keyOf, type PortsEnv, refuse } from "./ports-api.ts";

/** 外のサービスの設定を D1（connections）に置く・読む（docs/design/console.md の「連携」） */

type Row = { key_id: string; shown: string; updated_at: number; updated_by: string };

export type Stored = {
  /** 今の鍵で開けるか */
  current: boolean;
  shown: unknown;
  updated_at: number;
  updated_by: string;
};

export async function storedConnection(
  env: PortsEnv,
  account: string,
  { service, keyId }: { service: Service; keyId: string | undefined },
): Promise<Stored | null> {
  const row = await env.DB.prepare(
    "SELECT key_id, shown, updated_at, updated_by FROM connections WHERE account = ? AND service = ?",
  )
    .bind(account, service)
    .first<Row>();
  if (row === null) return null;
  const { key_id: sealedWith, shown, ...rest } = row;
  return { ...rest, current: sealedWith === keyId, shown: JSON.parse(shown) };
}

type SealKey = Omit<PortKey, "publicJwk">;

/** 封をする鍵。本体の Worker がまだ置いていなければ、断る答え */
export async function sealKeyOf(
  env: PortsEnv,
  account: string,
): Promise<SealKey | { refused: ApiAnswer }> {
  const error =
    "このアカウントの本体の Worker が、まだ鍵を置いていません（FIRE_PORTS_PRIVATE_KEY を置いて配る）";
  return (await keyOf(env, account)) ?? { refused: refuse(409, error) };
}

export async function storeConnection<S extends Service>(
  env: PortsEnv,
  at: { account: string; service: S; by: string; now: number },
  given: { key: SealKey; secret: ConnectionSecrets[S]; shown: object },
): Promise<ApiAnswer> {
  const sealed = await sealConnection(given.key, at, given.secret);
  await env.DB.prepare(
    `INSERT INTO connections (account, service, key_id, wrapped_key, iv, ciphertext, shown, updated_at,
       updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (account, service) DO UPDATE SET key_id = excluded.key_id,
       wrapped_key = excluded.wrapped_key, iv = excluded.iv, ciphertext = excluded.ciphertext,
       shown = excluded.shown, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
  )
    .bind(
      at.account,
      at.service,
      sealed.keyId,
      sealed.wrappedKey,
      sealed.iv,
      sealed.ciphertext,
      JSON.stringify(given.shown),
      at.now,
      at.by,
    )
    .run();
  return { status: 200, body: { saved: true } };
}

export async function removeConnection(
  env: PortsEnv,
  account: string,
  service: Service,
): Promise<ApiAnswer> {
  const done = await env.DB.prepare("DELETE FROM connections WHERE account = ? AND service = ?")
    .bind(account, service)
    .run();
  return { status: 200, body: { removed: done.meta.changes } };
}
