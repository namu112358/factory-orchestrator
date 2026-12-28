import { openConnection, type PortKey, type Service } from "./port-crypto.ts";
import { ownKey } from "./stored-ports.ts";

/**
 * 管理画面で登録した外のサービスの設定（D1 の connections。docs/design/console.md の「連携」）を、環境の値に重ねる。
 * 自分のアカウントは、自分が D1 に置いた公開鍵の行で引く（アカウントの名前を環境に置いていない Worker でも動く）
 */
type ConnectionEnv = { DB: D1Database; FIRE_PORTS_PRIVATE_KEY?: string };

type Row = {
  account: string;
  service: string;
  key_id: string;
  wrapped_key: string;
  iv: string;
  ciphertext: string;
};

type Overlay = Readonly<Record<string, string | undefined>>;

/** サービスごとの、環境の値の名前 → 登録した中身の名前 */
const NAMES: Record<Service, Readonly<Record<string, string>>> = {
  slack: { SLACK_BOT_TOKEN: "botToken", SLACK_SIGNING_SECRET: "signingSecret" },
};

/** 行を読み直す間。要求のたびに D1 と RSA を使わない */
const FRESH_MS = 60_000;

const known = new Map<string, { at: number; overlay: Overlay }>();

const isMissingTable = (error: unknown): boolean =>
  error instanceof Error && error.message.includes("no such table");

/** 開けない行の値は空にする（前の環境の値に戻すと、気づかないまま、別の送り先へ送り続ける） */
async function valuesOf(own: PortKey, row: Row): Promise<Overlay> {
  const service = Object.hasOwn(NAMES, row.service) ? (row.service as Service) : null;
  if (service === null) return {};
  const sealed = { wrappedKey: row.wrapped_key, iv: row.iv, ciphertext: row.ciphertext };
  const at = { account: row.account, service };
  const secret = row.key_id === own.keyId ? await openConnection(own, at, sealed) : null;
  if (secret === null) {
    console.error(
      "登録した設定を開けないので、使いません（鍵を替えたなら、登録し直してください）",
      service,
    );
  }
  return Object.fromEntries(
    Object.entries(NAMES[service]).map(([name, from]) => {
      const value = secret?.[from];
      return [name, typeof value === "string" ? value : undefined];
    }),
  );
}

async function read(env: ConnectionEnv, own: PortKey): Promise<Overlay> {
  const { results } = await env.DB.prepare(
    `SELECT c.account, c.service, c.key_id, c.wrapped_key, c.iv, c.ciphertext
     FROM fire_port_keys k JOIN connections c ON c.account = k.account WHERE k.key_id = ?`,
  )
    .bind(own.keyId)
    .all<Row>();
  const values = await Promise.all(results.map((row) => valuesOf(own, row)));
  return Object.assign({}, ...values) as Overlay;
}

/** D1 を読めない間は、前に読めた設定のまま動く。まだ 1 度も読めていなければ、覚えずに次の要求で読み直す */
async function overlayOf(env: ConnectionEnv, own: PortKey, now: number): Promise<Overlay> {
  const memo = known.get(own.keyId);
  if (memo !== undefined && now - memo.at < FRESH_MS) return memo.overlay;
  try {
    const overlay = await read(env, own);
    known.set(own.keyId, { at: now, overlay });
    return overlay;
  } catch (error) {
    const missing = isMissingTable(error);
    if (!missing) console.error("登録した設定を読めませんでした", error);
    const overlay = memo?.overlay ?? {};
    if (missing || memo !== undefined) known.set(own.keyId, { at: now, overlay });
    return overlay;
  }
}

/** 登録した設定が無ければ、渡した env そのもの */
export async function withStoredConnections<E extends ConnectionEnv>(
  env: E,
  now = Date.now(),
): Promise<E> {
  const own = await ownKey(env);
  if (own === null) return env;
  const overlay = await overlayOf(env, own, now);
  return Object.keys(overlay).length === 0 ? env : { ...env, ...overlay };
}

/** テストのあいだで、覚えを持ち越さない */
export function forgetStoredConnections(): void {
  known.clear();
}
