import { login } from "../flow/core/person.ts";
import { parseSlackUsers, slackUsersBroken } from "../flow/core/slack-target.ts";
import { appInstallationPermissions, appSelf } from "../github/read-token.ts";
import { TOOL_SETTINGS } from "../repository/core/naming.ts";
import { missingAppPermissions } from "./core/app-permissions.ts";
import { axiomConfigOf, type AxiomVars } from "./core/axiom-target.ts";
import { parseFirePortOrder } from "./core/fire-budget.ts";
import {
  DEFAULT_PORTS_NAME,
  type PortKind,
  PORTS_PREFIX,
  STORED_PORTS,
  type StoredPort,
  type StoredPorts,
  LIMIT_VARS,
} from "./core/ports.ts";
import { openPort, type PortKey, privatePortKey } from "./port-crypto.ts";
import { accountOf } from "./stored-app.ts";

/**
 * D1 に登録した起動の口（fire_ports）を読んで開ける（docs/design/routines.md の「登録した口」）。
 * 読むのは、自分のアカウントの行だけ（同じ D1 を使う、ほかのアカウントの Worker の行は読まない）。
 * 登録の無いアカウント・表がまだ無い D1 では、登録した口は無いものとして、環境の値の口で動く。
 * 登録があるのに開けない行（鍵を置いていない・鍵を替えた・行が壊れた）は、使わずに数える（その人を、
 * ほかの人のアカウントの既定の口で起動しない）
 */
type StoredEnv = { DB: D1Database; FIRE_PORTS_PRIVATE_KEY?: string; GITHUB_REPOSITORY?: string };

type Row = {
  account: string;
  login: string;
  repository: string;
  kind: string;
  slot: number;
  label: string;
  key_id: string;
  wrapped_key: string;
  iv: string;
  ciphertext: string;
};

/** 置いた値ごとに 1 回だけ読む。読めない値は、値が替わるまで 1 回だけ記録に出す */
const keys = new Map<string, Promise<PortKey | null>>();

export function ownKey(env: Pick<StoredEnv, "FIRE_PORTS_PRIVATE_KEY">): Promise<PortKey | null> {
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

/**
 * 開けた口を、行ごとに覚える（オーケストレーターは 30 秒ごとに読み直すので、毎回 RSA で開けない）。開けなかった行は覚えない。
 * 覚えの鍵には、行の置き場も入れる（暗号文を別の人の行に写したものを、置き場の確かめを通さずに返さない）
 */
const opened = new Map<string, { url: string; token: string }>();
const MAX_OPENED = 500;

async function open(key: PortKey, row: Row): Promise<{ url: string; token: string } | null> {
  const place = [row.account, row.login, row.repository.toLowerCase(), row.kind, row.slot];
  const memo = [key.keyId, ...place, row.iv, row.wrapped_key, row.ciphertext].join("\n");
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

/** 登録した口を読めなかった（表はあるのに、D1 が答えない）。登録が無いのとは分ける（既定の口に移さない） */
export class StoredPortsUnavailable extends Error {
  constructor(cause: unknown) {
    super("登録した起動の口を読めませんでした", { cause });
    this.name = "StoredPortsUnavailable";
  }
}

/** 表がまだ無い D1（マイグレーションの前）は、登録が無いのと同じ */
const isMissingTable = (error: unknown): boolean =>
  error instanceof Error && error.message.includes("no such table");

/**
 * 自分のアカウントの行。アカウントは、リポジトリの持ち主（本体の Worker は GitHub のアカウントごとに 1 つで、
 * 口を書く側も、リポジトリの持ち主とアカウントが同じ行だけを書く）
 */
async function rowsOf(env: StoredEnv, account: string): Promise<Row[]> {
  try {
    const found = await env.DB.prepare(
      `SELECT account, login, repository, kind, slot, label, key_id, wrapped_key, iv, ciphertext
       FROM fire_ports WHERE account = ? ORDER BY login, kind, slot`,
    )
      .bind(account)
      .all<Row>();
    return found.results;
  } catch (error) {
    if (isMissingTable(error)) return [];
    throw new StoredPortsUnavailable(error);
  }
}

/** 鍵が無い・鍵を替えた後の前の鍵の行・壊れた行は null（その口を使わない） */
async function storedPortOf(key: PortKey | null, row: Row): Promise<StoredPort | null> {
  if (row.key_id !== key?.keyId) return null;
  const secret = await open(key, row);
  if (secret === null) return null;
  const label = row.label === "" ? {} : { label: row.label };
  return { kind: kindOf(row.kind), slot: row.slot, ...secret, ...label };
}

type Person = { ports: StoredPort[]; broken: number };

/** ほかのリポジトリの口しか無い人も、登録のある人として並べる（環境の値の口に移さない） */
async function peopleOf(rows: readonly Row[], here: string, key: PortKey | null) {
  const people = new Map<string, Person>();
  for (const row of rows) {
    const person = people.get(row.login) ?? { ports: [], broken: 0 };
    people.set(row.login, person);
    if (row.repository.toLowerCase() !== here) continue;
    const port = await storedPortOf(key, row);
    if (port === null) person.broken += 1;
    else person.ports.push(port);
  }
  return people;
}

async function storedPortsOf(env: StoredEnv): Promise<StoredPorts[]> {
  const here = (env.GITHUB_REPOSITORY ?? "").trim().toLowerCase();
  const account = here.split("/")[0] ?? "";
  const rows = account === "" ? [] : await rowsOf(env, account);
  if (rows.length === 0) return [];
  const people = await peopleOf(rows, here, await ownKey(env));
  return [...people].map(([who, person]) => ({ login: who, ...person }));
}

/**
 * そのリポジトリの環境変数に、登録した口を重ねる。登録が 1 つも無ければ、渡した env そのもの
 * （登録を使わない配りの動きを変えない）。D1 が答えないときは StoredPortsUnavailable を投げる
 */
export async function withStoredPorts<E extends StoredEnv>(env: E): Promise<E> {
  const stored = await storedPortsOf(env);
  return stored.length === 0 ? env : { ...env, [STORED_PORTS]: stored };
}

/**
 * オーケストレーターが、リポジトリ用の環境変数を作り直すときに使う。D1 が答えないときは、前に読めた口のまま動く
 * （一時の失敗で、登録のある人を既定の口に移さない）
 */
export async function carryStoredPorts<E extends StoredEnv>(
  env: E,
  previous: object | null,
): Promise<E> {
  try {
    return await withStoredPorts(env);
  } catch (error) {
    console.error("登録した起動の口を読めないので、前に読めた口のまま動きます", error);
    const kept = (previous as Record<string, unknown> | null)?.[STORED_PORTS];
    return kept === undefined ? env : { ...env, [STORED_PORTS]: kept };
  }
}

type KeyEnv = StoredEnv & Parameters<typeof appSelf>[0] & { GITHUB_ACCOUNT?: string };

/** 自分の公開鍵を D1 に置く。同じ鍵がもう置いてあれば書かない */
async function publishKey(env: KeyEnv, account: string, now: number): Promise<void> {
  const key = await ownKey(env);
  if (key === null) return;
  const current = await env.DB.prepare("SELECT key_id FROM fire_port_keys WHERE account = ?")
    .bind(account)
    .first<{ key_id: string }>();
  if (current?.key_id === key.keyId) return;
  await env.DB.prepare(
    `INSERT INTO fire_port_keys (account, key_id, public_jwk, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (account) DO UPDATE SET key_id = excluded.key_id,
       public_jwk = excluded.public_jwk, updated_at = excluded.updated_at`,
  )
    .bind(account, key.keyId, key.publicJwk, now)
    .run();
}

type Facts = Record<string, boolean | string | string[] | Record<string, string> | null>;

/**
 * 本体の Worker の様子（管理画面が、リポジトリを live にする前の確かめに出す。src/console/core/modes.ts が読む）。
 * 秘密の値は入れず、置いてあるかどうか・App に足りない権限の名前・待つチェックの名前だけ（口の中身のリポジトリの名前も入れない）
 */
function workerFacts(
  env: object,
  read: { portKey: boolean; appMissing: string[] | null; appSlug: string | null },
): Facts {
  const values = env as Record<string, unknown>;
  const has = (name: string): boolean => {
    const value = values[name];
    return typeof value === "string" && value.trim() !== "";
  };
  const people = Object.keys(env).some(
    (name) => name.startsWith(PORTS_PREFIX) && name !== DEFAULT_PORTS_NAME && has(name),
  );
  const slackUsers = typeof values["SLACK_USERS"] === "string" ? values["SLACK_USERS"] : "";
  const placed = (names: readonly string[]) =>
    Object.fromEntries(names.filter(has).map((name) => [name, String(values[name])]));
  return {
    app_missing: read.appMissing,
    // 管理画面が、もう App のあるアカウントに App を作る前の確かめに読む
    app: has("GITHUB_APP_ID"),
    // 管理画面が、リポジトリを足す GitHub の画面を開くのに読む
    app_slug: read.appSlug,
    claim_key: has("ROUTINE_CLAIM_KEY"),
    otlp_key: has("OTLP_KEY"),
    // 管理画面が、登録の無いときに、環境の値で動いているかを出すのに使う
    slack_env: has("SLACK_BOT_TOKEN"),
    axiom_env: axiomConfigOf(env as AxiomVars) !== null,
    // 管理画面が、環境の値の対応を出し、ほかの人の ID を取る登録を断るのに使う（ID は秘密の値ではない）
    slack_users: Object.fromEntries(parseSlackUsers(slackUsers)),
    // 形の合わない組があると、登録が 1 人も無い間は DM が止まる（管理画面が、使っていると出さないため）
    slack_users_broken: slackUsersBroken(slackUsers),
    port_key: read.portKey,
    default_port: has("ROUTINE_FIRE_URL") && has("ROUTINE_FIRE_TOKEN"),
    default_ports: has(DEFAULT_PORTS_NAME),
    env_ports: people,
    // 管理画面が、GitHub App の Webhook の送り先を作るのに読む（秘密の値ではない）
    url: has("WORKER_PUBLIC_URL") ? String(values["WORKER_PUBLIC_URL"]).trim() : "",
    // 管理画面が、推奨するツールの動きを読むのに使う（チェックの名前。秘密の値ではない）
    tools: placed(TOOL_SETTINGS),
    // 管理画面が、リポジトリごとの設定が無いときの、同時に進める数を出すのに使う
    limits: placed(LIMIT_VARS),
    // 同じく、起動用 API の使い方を出すのに使う
    fire_port_order: parseFirePortOrder(placed(["FIRE_PORT_ORDER"])["FIRE_PORT_ORDER"]).order,
  };
}

/**
 * 管理画面の Worker のために、公開鍵（口を暗号にする）と自分の様子を D1 に置く。アカウントは App の持ち主
 * （非公開の App は、持ち主のアカウントにしか入らない）。App の持ち主が分からなければ、何も置かない
 */
export async function publishToConsole(
  env: KeyEnv,
  fetcher: typeof fetch,
  now: number,
): Promise<"published" | "no-account"> {
  // App をまだ持たない Worker（管理画面から App を作る前）は、置いてあるアカウントの名前で置く
  const self = await appSelf(env, fetcher);
  const account = login(self?.owner)?.toLowerCase() ?? accountOf(env);
  if (account === "") return "no-account";
  await publishKey(env, account, now);
  const granted = await appInstallationPermissions(env, fetcher, account, { now });
  const facts = workerFacts(env, {
    portKey: (await ownKey(env)) !== null,
    appMissing: granted === null ? null : missingAppPermissions(granted),
    appSlug: self?.slug ?? null,
  });
  await env.DB.prepare(
    `INSERT INTO worker_status (account, facts, checked_at) VALUES (?, ?, ?)
     ON CONFLICT (account) DO UPDATE SET facts = excluded.facts, checked_at = excluded.checked_at`,
  )
    .bind(account, JSON.stringify(facts), now)
    .run();
  return "published";
}
