import { formatPort, type PortKind } from "../dispatch/core/ports.ts";
import { publicPortKey, sealPort } from "../dispatch/port-crypto.ts";
import { claimArrived, pasteOutdated } from "./core/last-fire.ts";
import {
  fireHosts,
  isAdmin,
  parseRegister,
  parseRemove,
  parseRename,
  type RegisterInput,
} from "./core/ports-input.ts";
import type { Session } from "./session.ts";
import { visible } from "./view.ts";

/**
 * 口を登録する API（docs/design/console.md）。書き込み専用で、登録済みの URL とトークンは返さない（開ける鍵を持たない）。
 * 人は、自分が入れるアカウントの、自分の口だけを見て・書いて・消せる。管理する人（CONSOLE_ADMINS）は、
 * 自分が入れるアカウントの全員の口を見て・消せる（ほかの人の口は書けない。口は、その人のアカウントで動くため）。
 * だれにも、本人が GitHub で見られないリポジトリの名前は出さない（view.ts）
 */
export type PortsEnv = { DB: D1Database; CONSOLE_ADMINS?: string; FIRE_URL_HOSTS?: string };

type Listed = {
  login: string;
  repository: string;
  kind: string;
  slot: number;
  label: string;
  token_tail: string;
  updated_at: number;
  updated_by: string;
  /** 本体の Worker の今の鍵で開けるか（鍵を替えた後の、前の鍵の口は false。登録し直す） */
  current: boolean;
  /** その口の最後の起動（この 30 日。無ければ null） */
  last: LastFire | null;
};

/** result が null なのは、起動の途中か、結果が届かなかった起動（本体の Worker は呼ぶ前に行を書く） */
type LastFire = {
  result: string | null;
  http_status: number | null;
  called_at: number;
  job: string;
  /** その起動で `/claim` が届いたか（null は、まだ分からない） */
  claimed: boolean | null;
  /** Routine に貼った指示文が古いか */
  outdated: boolean;
};
const LAST_FIRE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** 口の名前（リポジトリと `login:dev-a/refine#2` の形）ごとの、最後の起動。SQLite は、MAX と並べた列を、その行から取る */
async function lastFires(env: PortsEnv, account: string, now: number) {
  const found = await env.DB.prepare(
    `WITH last AS (
       SELECT lower(repository) AS repository, port, issue, run, result, http_status, job,
         MAX(called_at) AS called_at
       FROM routine_fire_attempts
       WHERE called_at > ?1 AND lower(repository) LIKE ?2 AND port LIKE 'login:%'
       GROUP BY lower(repository), port
     ), claims AS (
       SELECT lower(repository) AS repository, issue, run, paste FROM routine_claims
       WHERE received_at > ?1 AND lower(repository) LIKE ?2
     )
     SELECT repository, port, result, http_status, job, called_at,
       (repository, issue, run) IN (SELECT repository, issue, run FROM claims) AS found,
       (repository, issue, run) IN (
         SELECT repository, issue, run FROM claims WHERE paste IS NOT NULL
       ) AS pasted
     FROM last`,
  )
    .bind(now - LAST_FIRE_WINDOW_MS, `${account}/%`)
    .all<
      Omit<LastFire, "claimed" | "outdated"> & {
        repository: string;
        port: string;
        found: number;
        pasted: number;
      }
    >();
  return new Map(
    found.results.map(({ repository, port, found: arrived, pasted, ...last }) => [
      `${repository} ${port}`,
      {
        ...last,
        claimed: claimArrived(last, arrived === 1, now),
        outdated: pasteOutdated(last, { found: arrived === 1, pasted: pasted === 1 }),
      },
    ]),
  );
}

/** 登録（上書き）より前の起動は出さない。環境の値の口も同じ名前で記録されるので、前の口の結果が、登録した口のものに見える */
const sinceRegistered = (last: LastFire | undefined, registeredAt: number): LastFire | null =>
  last !== undefined && last.called_at >= registeredAt ? last : null;

/** 見られなくなったリポジトリの口も数える（本体の Worker は、その口があるだけで、環境の値の口を使わない） */
export async function hasPort(env: PortsEnv, account: string, login: string): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT 1 FROM fire_ports WHERE account = ? AND login = ? LIMIT 1",
  )
    .bind(account, login)
    .first();
  return row !== null;
}

/**
 * registered は、このアカウントに自分の口が 1 つでもあるか。登録のある人は、環境の値の口・既定の口を使わない
 * （docs/design/routines.md の「登録した口」）ので、口の無いリポジトリ（without）では起動されず、人の番になる。
 * 登録の無い人は今までどおり環境の値の口で動くので、without は出さない。口は小文字で、台帳は書いたままの名前で持つ
 */
const ownPorts = (
  watched: readonly string[],
  mine: readonly string[],
  registered: boolean,
): { registered: boolean; without: string[] } => ({
  registered,
  without: registered ? watched.filter((name) => !mine.includes(name.toLowerCase())) : [],
});

const kindOf = (kind: string): PortKind | null =>
  kind === "refine" || kind === "implement" ? kind : null;

const fireKey = (row: { login: string; repository: string; kind: string; slot: number }): string =>
  `${row.repository.toLowerCase()} ${formatPort({ owner: row.login, kind: kindOf(row.kind), index: row.slot })}`;

export type ApiAnswer = { status: number; body: Record<string, unknown> };
export const refuse = (status: number, error: string): ApiAnswer => ({ status, body: { error } });

const TAIL = 4;

export async function keyOf(env: PortsEnv, account: string) {
  const row = await env.DB.prepare("SELECT public_jwk FROM fire_port_keys WHERE account = ?")
    .bind(account)
    .first<{ public_jwk: string }>();
  return row === null ? null : publicPortKey(row.public_jwk);
}

export async function listPorts(
  env: PortsEnv,
  who: Session,
  account: string,
  now: number,
): Promise<ApiAnswer> {
  const me = who.login.toLowerCase();
  const admin = isAdmin(env.CONSOLE_ADMINS, me);
  const key = await keyOf(env, account);
  const found = await env.DB.prepare(
    `SELECT login, repository, kind, slot, label, token_tail, updated_at, updated_by, key_id
     FROM fire_ports WHERE account = ?1 AND (?2 = 1 OR login = ?3)
       AND ${visible("repository", { id: "?4", account: "?1" })}
     ORDER BY login, repository, kind, slot`,
  )
    .bind(account, admin ? 1 : 0, me, who.view)
    .all<Omit<Listed, "current" | "last"> & { key_id: string }>();
  const fires = await lastFires(env, account, now);
  const ports: Listed[] = found.results.map(({ key_id: keyId, ...row }) => ({
    ...row,
    current: keyId === key?.keyId,
    last: sinceRegistered(fires.get(fireKey(row)), row.updated_at),
  }));
  const watched = await env.DB.prepare(
    `SELECT repository FROM repositories
     WHERE lower(repository) LIKE ?1 AND ${visible("repository", { id: "?2", account: "?3" })}
     ORDER BY repository`,
  )
    .bind(`${account}/%`, who.view, account)
    .all<{ repository: string }>();
  return {
    status: 200,
    body: {
      account,
      login: me,
      admin,
      ready: key !== null,
      repositories: watched.results.map((r) => r.repository),
      ...ownPorts(
        watched.results.map((r) => r.repository),
        ports.filter((p) => p.login === me).map((p) => p.repository),
        await hasPort(env, account, me),
      ),
      ports,
    },
  };
}

/** 台帳にあって、その人が見られるリポジトリの名前。無いことと見られないことは、答えで分けない */
async function watchedName(env: PortsEnv, who: Session, account: string, repository: string) {
  if (repository.toLowerCase().split("/")[0] !== account) return null;
  const row = await env.DB.prepare(
    `SELECT repository FROM repositories
     WHERE lower(repository) = lower(?1) AND ${visible("repository", { id: "?2", account: "?3" })}`,
  )
    .bind(repository, who.view, account)
    .first<{ repository: string }>();
  // fire_ports の行は、リポジトリの名前を小文字で持つ（書き方の違う同じリポジトリの行を並ばせない）
  return row?.repository.toLowerCase() ?? null;
}

async function store(
  env: PortsEnv,
  place: { account: string; login: string; repository: string },
  input: RegisterInput,
  now: number,
): Promise<ApiAnswer> {
  const key = await keyOf(env, place.account);
  if (key === null) {
    return refuse(
      409,
      "このアカウントの本体の Worker が、まだ鍵を置いていません（FIRE_PORTS_PRIVATE_KEY を置いて配る）",
    );
  }
  const { kind, slot, url, token, label } = input;
  const sealed = await sealPort(key, { ...place, kind, slot }, { url, token });
  await env.DB.prepare(
    `INSERT INTO fire_ports (account, login, repository, kind, slot, label, key_id, wrapped_key,
       iv, ciphertext, token_tail, updated_at, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (account, login, repository, kind, slot) DO UPDATE SET
       label = excluded.label, key_id = excluded.key_id, wrapped_key = excluded.wrapped_key,
       iv = excluded.iv, ciphertext = excluded.ciphertext, token_tail = excluded.token_tail,
       updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
  )
    .bind(
      place.account,
      place.login,
      place.repository,
      kind,
      slot,
      label,
      sealed.keyId,
      sealed.wrappedKey,
      sealed.iv,
      sealed.ciphertext,
      token.slice(-TAIL),
      now,
      place.login,
    )
    .run();
  return { status: 200, body: { saved: true } };
}

export async function registerPort(
  env: PortsEnv,
  who: Session,
  account: string,
  given: { body: unknown; now: number },
): Promise<ApiAnswer> {
  const input = parseRegister(given.body, fireHosts(env.FIRE_URL_HOSTS));
  if ("problem" in input) return refuse(400, input.problem);
  const repository = await watchedName(env, who, account, input.repository);
  if (repository === null) return refuse(400, "本体の Worker が見ていないリポジトリです");
  return store(env, { account, login: who.login.toLowerCase(), repository }, input, given.now);
}

/**
 * 名前（Claude のアカウント）だけを変える。名前は暗号文に結び付けていない（port-crypto.ts の置き場）ので、封をし直さない。
 * 登録と同じく、自分の口だけ。登録の時刻は進めない（進めると、それより前の「最後の起動」が消える）
 */
export async function renamePort(
  env: PortsEnv,
  who: Session,
  account: string,
  body: unknown,
): Promise<ApiAnswer> {
  const input = parseRename(body);
  if ("problem" in input) return refuse(400, input.problem);
  const done = await env.DB.prepare(
    `UPDATE fire_ports SET label = ?1 WHERE account = ?2 AND login = ?3
       AND lower(repository) = lower(?4) AND kind = ?5 AND slot = ?6`,
  )
    .bind(input.label, account, who.login.toLowerCase(), input.repository, input.kind, input.slot)
    .run();
  return done.meta.changes === 0
    ? refuse(404, "起動用 API が見つかりません。消されていないか、画面を読み直してください")
    : { status: 200, body: { renamed: true } };
}

export async function removePort(
  env: PortsEnv,
  who: Session,
  account: string,
  body: unknown,
): Promise<ApiAnswer> {
  const input = parseRemove(body);
  if ("problem" in input) return refuse(400, input.problem);
  const me = who.login.toLowerCase();
  const target = (input.login ?? me).toLowerCase();
  if (target !== me && !isAdmin(env.CONSOLE_ADMINS, me)) {
    return refuse(403, "ほかの人の起動用 API は消せません");
  }
  // 自分の口は、見られなくなったリポジトリのものでも消せる（自分のトークンを片付けられるようにする）
  const done = await env.DB.prepare(
    `DELETE FROM fire_ports WHERE account = ?1 AND login = ?2 AND lower(repository) = lower(?3)
       AND kind = ?4 AND slot = ?5
       AND (login = ?6 OR ${visible("repository", { id: "?7", account: "?1" })})`,
  )
    .bind(account, target, input.repository, input.kind, input.slot, me, who.view)
    .run();
  return { status: 200, body: { removed: done.meta.changes } };
}
