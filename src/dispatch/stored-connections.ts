import { login } from "../flow/core/person.ts";
import { parseSlackUsers } from "../flow/core/slack-target.ts";
import { appOwner } from "../github/read-token.ts";
import { openConnection, type PortKey, type Service } from "./port-crypto.ts";
import { accountOf } from "./stored-app.ts";
import { ownKey } from "./stored-ports.ts";

/**
 * 管理画面で登録した外のサービスの設定（D1 の connections。docs/design/console.md の「連携」）を、環境の値に重ねる。
 * 環境の値で動くのは、自分のアカウントの登録が無いと読めたときだけ。開けない・読めないときは、前の送り先へ送らない
 */
type ConnectionEnv = Parameters<typeof appOwner>[0] & {
  DB: D1Database;
  FIRE_PORTS_PRIVATE_KEY?: string;
  GITHUB_ACCOUNT?: string;
  SLACK_USERS?: string;
};

type Row = {
  account: string;
  service: string;
  key_id: string;
  wrapped_key: string;
  iv: string;
  ciphertext: string;
};

type UserRow = { account: string; login: string; slack_id: string };

type Overlay = Readonly<Record<string, string | undefined>>;

/** サービスごとの、環境の値の名前 → 登録した中身の名前 */
const NAMES: Record<Service, Readonly<Record<string, string>>> = {
  slack: { SLACK_BOT_TOKEN: "botToken", SLACK_SIGNING_SECRET: "signingSecret" },
  axiom: {
    AXIOM_TOKEN: "token",
    AXIOM_DOMAIN: "domain",
    AXIOM_DATASET_LOGS: "logs",
    AXIOM_DATASET_TRACES: "traces",
    AXIOM_DATASET_METRICS: "metrics",
  },
};

/** 登録があるかを読めなかった印。知らせを捨てずに、後でやり直すために使う */
const UNKNOWN = Symbol("connections-unknown");

export const connectionsUnknown = (env: object): boolean => UNKNOWN in env;

/** 行を読み直す間。要求のたびに D1 と RSA を使わない */
const FRESH_MS = 60_000;

const known = new Map<string, { at: number; overlay: Overlay }>();

const isMissingTable = (error: unknown): boolean =>
  error instanceof Error && error.message.includes("no such table");

const namesOf = (service: Service): [string, string][] => Object.entries(NAMES[service]);

const isService = (service: string): service is Service => Object.hasOwn(NAMES, service);

function secretOf(own: PortKey | null, row: Row & { service: Service }) {
  if (own === null || row.key_id !== own.keyId) return Promise.resolve(null);
  const sealed = { wrappedKey: row.wrapped_key, iv: row.iv, ciphertext: row.ciphertext };
  return openConnection(own, row, sealed);
}

/** 開けない行の値は空にする（前の環境の値に戻すと、気づかないまま、別の送り先へ送り続ける） */
async function valuesOf(own: PortKey | null, row: Row): Promise<Overlay> {
  const { service } = row;
  if (!isService(service)) return {};
  const secret = await secretOf(own, { ...row, service });
  if (secret === null) {
    console.error(
      "登録した設定を開けないので、使いません（鍵を替えたなら、登録し直してください）",
      service,
    );
  }
  return Object.fromEntries(
    namesOf(service).map(([name, from]) => {
      const value = secret?.[from];
      return [name, typeof value === "string" ? value : undefined];
    }),
  );
}

/**
 * 自分のアカウント。名前を変えたアカウントでは前の名前の行も残るので、新しい行を使う。鍵を替えた直後は、公開鍵の行がまだ前の鍵のもの（置き直すのは毎時）なので、App の持ち主か、
 * 環境に置いた名前で引く。どれでも分からなければ、登録が無いのとは分けて、読めなかったものとして投げる
 */
async function ownAccount(env: ConnectionEnv, own: PortKey | null): Promise<string> {
  const published = await env.DB.prepare(
    "SELECT account FROM fire_port_keys WHERE key_id = ? ORDER BY updated_at DESC",
  )
    .bind(own?.keyId ?? "")
    .first<{ account: string }>();
  if (published !== null) return published.account;
  const owner = login(await appOwner(env, fetch))?.toLowerCase() ?? accountOf(env);
  const account = owner || (env.GITHUB_REPOSITORY ?? "").trim().toLowerCase().split("/")[0];
  if (!account) throw new Error("自分のアカウントが分かりません");
  return account;
}

/** 表がまだ無ければ（マイグレーションの前に配った Worker）、登録が無いのと同じ */
async function rowsOf<R>(env: ConnectionEnv, sql: string): Promise<R[]> {
  try {
    return (await env.DB.prepare(sql).all<R>()).results;
  } catch (error) {
    if (isMissingTable(error)) return [];
    throw error;
  }
}

/**
 * 環境の値の対応に、管理画面で登録した人を重ねる。同じ人か、同じ ID なら、登録だけを使う（1 つの ID が 2 人に付くと、ボタンを
 * 押した人を決められない。ほかの人の ID を登録できるのは、管理画面が管理する人に限る）。環境の側の、形の合わない組は使わない
 */
function usersOf(env: ConnectionEnv, mine: readonly UserRow[]): Overlay {
  if (mine.length === 0) return {};
  const taken = new Set(mine.map((row) => row.slack_id));
  const placed = [...parseSlackUsers(env.SLACK_USERS)].filter(([, id]) => !taken.has(id));
  const registered = mine.map((row) => [row.login, row.slack_id]);
  return { SLACK_USERS: JSON.stringify(Object.fromEntries([...placed, ...registered])) };
}

async function read(env: ConnectionEnv, own: PortKey | null): Promise<Overlay> {
  const [rows, users] = await Promise.all([
    rowsOf<Row>(
      env,
      "SELECT account, service, key_id, wrapped_key, iv, ciphertext FROM connections",
    ),
    rowsOf<UserRow>(env, "SELECT account, login, slack_id FROM slack_users"),
  ]);
  // だれも登録していない間は、アカウントを調べない
  if (rows.length === 0 && users.length === 0) return {};
  const account = await ownAccount(env, own);
  const mine = <R extends { account: string }>(all: R[]) =>
    all.filter((row) => row.account === account);
  const values = await Promise.all(mine(rows).map((row) => valuesOf(own, row)));
  return Object.assign(usersOf(env, mine(users)), ...values) as Overlay;
}

/** D1 を読めない間は、前に読めた設定のまま動く。まだ 1 度も読めていなければ null（次の要求で読み直す） */
async function overlayOf(
  env: ConnectionEnv,
  own: PortKey | null,
  { now, fresh }: { now: number; fresh: boolean },
): Promise<Overlay | null> {
  const id = own?.keyId ?? "";
  const memo = fresh ? undefined : known.get(id);
  if (memo !== undefined && now - memo.at < FRESH_MS) return memo.overlay;
  const overlay = await read(env, own).catch((error: unknown) => {
    console.error("登録した設定を読めませんでした", error);
    return memo?.overlay ?? null;
  });
  if (overlay !== null) known.set(id, { at: now, overlay });
  return overlay;
}

/** 読めなかったときは、どのサービスの値も空にし、印を付ける */
const unread = (): object => ({
  ...Object.fromEntries(
    Object.keys(NAMES)
      .filter(isService)
      .flatMap((service) => namesOf(service).map(([name]) => [name, undefined])),
  ),
  [UNKNOWN]: true,
});

/** 登録した設定が無ければ、渡した env そのもの。fresh なら、覚えを使わない（読めなければ、前の設定でも動かない） */
export async function withStoredConnections<E extends ConnectionEnv>(
  env: E,
  at?: { now?: number; fresh?: boolean },
): Promise<E> {
  const { now = Date.now(), fresh = false } = at ?? {};
  const overlay = await overlayOf(env, await ownKey(env), { now, fresh });
  if (overlay === null) return { ...env, ...unread() };
  return Object.keys(overlay).length === 0 ? env : { ...env, ...overlay };
}

/** テストのあいだで、覚えを持ち越さない */
export function forgetStoredConnections(): void {
  known.clear();
}
