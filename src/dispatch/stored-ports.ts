import { login } from "../flow/core/person.ts";
import { appOwner } from "../github/read-token.ts";
import { type PortKind, STORED_PORTS, type StoredPort, type StoredPorts } from "./core/ports.ts";
import { openPort, type PortKey, privatePortKey } from "./port-crypto.ts";

/**
 * D1 に登録した起動の口（fire_ports）を読んで開ける（docs/design/routines.md の「登録した口」）。
 * 読むのは、自分の公開鍵で暗号にした行だけ（同じ D1 を使う、ほかのアカウントの Worker の行は読まない）。
 * 鍵（FIRE_PORTS_PRIVATE_KEY）を置いていない・表がまだ無い・D1 を読めないなら、登録した口は無いものとして、環境の値の口で動く
 */
type StoredEnv = { DB: D1Database; FIRE_PORTS_PRIVATE_KEY?: string; GITHUB_REPOSITORY?: string };

type Row = {
  account: string;
  login: string;
  repository: string;
  kind: string;
  slot: number;
  label: string;
  wrapped_key: string;
  iv: string;
  ciphertext: string;
};

/** 置いた値ごとに 1 回だけ読む。読めない値は、値が替わるまで 1 回だけ記録に出す */
const keys = new Map<string, Promise<PortKey | null>>();

function ownKey(env: StoredEnv): Promise<PortKey | null> {
  const text = env.FIRE_PORTS_PRIVATE_KEY?.trim() ?? "";
  if (text === "") return Promise.resolve(null);
  const known = keys.get(text);
  if (known !== undefined) return known;
  const read = privatePortKey(text).then((key) => {
    if (key === null)
      console.error("FIRE_PORTS_PRIVATE_KEY を鍵として読めません（登録した口を使いません）");
    return key;
  });
  keys.clear();
  keys.set(text, read);
  return read;
}

/** 開けた口を、行の暗号文ごとに覚える（指揮は 30 秒ごとに読み直すので、毎回 RSA で開けない）。開けなかった行は覚えない */
const opened = new Map<string, { url: string; token: string }>();
const MAX_OPENED = 500;

async function open(key: PortKey, row: Row): Promise<{ url: string; token: string } | null> {
  const memo = `${key.keyId}\n${row.wrapped_key}\n${row.ciphertext}`;
  const known = opened.get(memo);
  if (known !== undefined) return known;
  const secret = await openPort(key, row, {
    wrappedKey: row.wrapped_key,
    iv: row.iv,
    ciphertext: row.ciphertext,
  });
  if (secret === null) return null;
  if (opened.size >= MAX_OPENED) opened.clear();
  opened.set(memo, secret);
  return secret;
}

const kindOf = (kind: string): PortKind | null =>
  kind === "refine" || kind === "implement" ? kind : null;

async function rowsOf(env: StoredEnv, key: PortKey): Promise<Row[]> {
  try {
    const found = await env.DB.prepare(
      `SELECT account, login, repository, kind, slot, label, wrapped_key, iv, ciphertext
       FROM fire_ports WHERE key_id = ? ORDER BY login, kind, slot`,
    )
      .bind(key.keyId)
      .all<Row>();
    return found.results;
  } catch (error) {
    console.error("登録した起動の口を読めませんでした（環境の値の口で動きます）", error);
    return [];
  }
}

async function storedPortOf(key: PortKey, row: Row): Promise<StoredPort | null> {
  const secret = await open(key, row);
  if (secret === null) return null;
  const label = row.label === "" ? {} : { label: row.label };
  return { kind: kindOf(row.kind), slot: row.slot, ...secret, ...label };
}

async function storedPortsOf(env: StoredEnv): Promise<StoredPorts[]> {
  const key = await ownKey(env);
  if (key === null) return [];
  const here = (env.GITHUB_REPOSITORY ?? "").trim().toLowerCase();
  const people = new Map<string, { ports: StoredPort[]; broken: number }>();
  for (const row of await rowsOf(env, key)) {
    const person = people.get(row.login) ?? { ports: [], broken: 0 };
    people.set(row.login, person);
    // ほかのリポジトリの口しか無い人も、登録のある人として並べる（環境の値の口に移さない）
    if (row.repository.toLowerCase() !== here) continue;
    const port = await storedPortOf(key, row);
    if (port === null) person.broken += 1;
    else person.ports.push(port);
  }
  return [...people].map(([who, person]) => ({ login: who, ...person }));
}

/**
 * そのリポジトリの環境変数に、登録した口を重ねる。登録が 1 つも無ければ、渡した env そのもの
 * （登録を使わない配りの動きを変えない）
 */
export async function withStoredPorts<E extends StoredEnv>(env: E): Promise<E> {
  const stored = await storedPortsOf(env);
  return stored.length === 0 ? env : { ...env, [STORED_PORTS]: stored };
}

type KeyEnv = StoredEnv & Parameters<typeof appOwner>[0];

/**
 * 自分の公開鍵を D1 に置く（管理画面の Worker が、口を暗号にするのに読む）。同じ鍵がもう置いてあれば書かない。
 * アカウントは App の持ち主（非公開の App は、持ち主のアカウントにしか入らない）。答えは、置いた・もう有った・置けない理由
 */
export async function publishPortKey(
  env: KeyEnv,
  fetcher: typeof fetch,
  now: number,
): Promise<"published" | "current" | "no-key" | "no-account"> {
  const key = await ownKey(env);
  if (key === null) return "no-key";
  const owner = login(await appOwner(env, fetcher));
  if (owner === null) return "no-account";
  const account = owner.toLowerCase();
  const current = await env.DB.prepare("SELECT key_id FROM fire_port_keys WHERE account = ?")
    .bind(account)
    .first<{ key_id: string }>();
  if (current?.key_id === key.keyId) return "current";
  await env.DB.prepare(
    `INSERT INTO fire_port_keys (account, key_id, public_jwk, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (account) DO UPDATE SET key_id = excluded.key_id,
       public_jwk = excluded.public_jwk, updated_at = excluded.updated_at`,
  )
    .bind(account, key.keyId, key.publicJwk, now)
    .run();
  return "published";
}
