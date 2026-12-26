import {
  liveWarnings,
  type ModeChange,
  parseFacts,
  parseModeChange,
  type Readiness,
} from "./core/modes.ts";
import { isAdmin } from "./core/ports-input.ts";
import { toolStatuses, toolWarnings } from "./core/tools.ts";
import type { ApiAnswer, PortsEnv } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { type Tooling, toolingOf } from "./tools.ts";
import { visible } from "./view.ts";

/**
 * 見るリポジトリの動かし方（台帳の mode）を、管理画面から切り替える（docs/design/console.md）。
 * 見るのは、そのアカウントに入れる人（リポジトリは、本人が GitHub で見られるものだけ。view.ts）。切り替えられるのは、管理する人（CONSOLE_ADMINS）だけ。
 * live にするときは、気がかり（鍵・口の抜け）があれば、いったん 409 で返し、読んだうえでの要求（confirmed）だけを通す。
 * shadow・paused へは、すぐ切り替える（止めるのを待たせない）
 */
const HISTORY = 20;

type Row = {
  repository: string;
  mode: string;
  updated_at: number;
  ports: number;
  settings: string;
  /** 記録の綴り。手で足した台帳の行とは、大文字と小文字が違うことがある（watchedRepositories） */
  recorded: string;
};

async function readinessOf(env: PortsEnv, account: string): Promise<Omit<Readiness, "ports">> {
  const row = await env.DB.prepare("SELECT facts, checked_at FROM worker_status WHERE account = ?")
    .bind(account)
    .first<{ facts: string; checked_at: number }>();
  return { facts: parseFacts(row?.facts), checkedAt: row?.checked_at ?? null };
}

/** その人が見られる、そのアカウントのリポジトリと、登録した口（本体の Worker が置いた今の公開鍵で暗号にしたもの）の数 */
async function rowsOf(env: PortsEnv, who: Session, account: string): Promise<Row[]> {
  const found = await env.DB.prepare(
    `SELECT r.repository, r.mode, r.updated_at, r.settings,
       COALESCE((SELECT s.repository FROM issue_snapshots s WHERE lower(s.repository) = lower(r.repository)
         ORDER BY s.read_at DESC LIMIT 1), r.repository) AS recorded,
       (SELECT COUNT(*) FROM fire_ports p
          JOIN fire_port_keys k ON k.account = p.account AND k.key_id = p.key_id
         WHERE p.account = ?1 AND lower(p.repository) = lower(r.repository)) AS ports
     FROM repositories r
     WHERE lower(r.repository) LIKE ?2 AND ${visible("r.repository", { id: "?3", account: "?1" })}
     ORDER BY r.repository`,
  )
    .bind(account, `${account}/%`, who.view)
    .all<Row>();
  return found.results;
}

type Checked = { ready: Omit<Readiness, "ports">; tooling: ReadonlyMap<string, Tooling> };

async function check(env: PortsEnv, account: string, rows: readonly Row[]): Promise<Checked> {
  const ready = await readinessOf(env, account);
  return { ready, tooling: await toolingOf(env, rows, ready.facts?.tools ?? {}) };
}

function warningsOf(row: Row, { ready, tooling }: Checked, now: number): string[] {
  const tools = tooling.get(row.recorded);
  return [
    ...liveWarnings({ ...ready, ports: row.ports }, now),
    ...(tools === undefined ? [] : toolWarnings(tools.naming, tools.seen)),
  ];
}

function shown(row: Row, checked: Checked, now: number) {
  const { repository, mode, updated_at, ports } = row;
  const tools = checked.tooling.get(row.recorded);
  return {
    repository,
    mode,
    updated_at,
    ports,
    tools: tools === undefined ? [] : toolStatuses(tools.naming, tools.seen),
    warnings: warningsOf(row, checked, now),
  };
}

export async function listModes(
  env: PortsEnv,
  who: Session,
  account: string,
  now: number,
): Promise<ApiAnswer> {
  const rows = await rowsOf(env, who, account);
  const checked = await check(env, account, rows);
  const changes = await env.DB.prepare(
    `SELECT repository, from_mode, to_mode, changed_by, changed_at FROM repository_mode_changes
     WHERE lower(repository) LIKE ?1 AND ${visible("repository", { id: "?3", account: "?4" })}
     ORDER BY changed_at DESC, id DESC LIMIT ?2`,
  )
    .bind(`${account}/%`, HISTORY, who.view, account)
    .all();
  return {
    status: 200,
    body: {
      admin: isAdmin(env.CONSOLE_ADMINS, who.login),
      checked_at: checked.ready.checkedAt,
      repositories: rows.map((row) => shown(row, checked, now)),
      changes: changes.results,
    },
  };
}

/** 切り替えない理由（無ければ null）。live にするときの気がかりは、読んだうえでの要求（confirmed）なら通す */
async function refusal(
  env: PortsEnv,
  account: string,
  given: { change: ModeChange; row: Row; now: number },
): Promise<ApiAnswer | null> {
  const { change, row, now } = given;
  if (change.mode !== "live" || change.confirmed) return null;
  const warnings = warningsOf(row, await check(env, account, [row]), now);
  if (warnings.length === 0) return null;
  return { status: 409, body: { error: "live にする前に確かめてください", warnings } };
}

/** 読んでから書くまでの間に、ほかの人が切り替えていたら、書かない（記録の「前の mode」を誤らせない） */
async function write(
  env: PortsEnv,
  who: Session,
  given: { change: ModeChange; row: Row; now: number },
): Promise<ApiAnswer> {
  const { change, row, now } = given;
  const [updated] = await env.DB.batch([
    env.DB.prepare(
      "UPDATE repositories SET mode = ?1, updated_at = ?2 WHERE repository = ?3 AND mode = ?4",
    ).bind(change.mode, now, row.repository, row.mode),
    env.DB.prepare(
      `INSERT INTO repository_mode_changes (repository, from_mode, to_mode, changed_by, changed_at)
       SELECT ?1, ?2, ?3, ?4, ?5 WHERE changes() > 0`,
    ).bind(row.repository, row.mode, change.mode, who.login.toLowerCase(), now),
  ]);
  return (updated?.meta.changes ?? 0) === 0
    ? { status: 409, body: { error: "ほかの人が切り替えました。読み直してください" } }
    : { status: 200, body: { changed: true, mode: change.mode } };
}

const bad = (status: number, error: string): ApiAnswer => ({ status, body: { error } });

export async function changeMode(
  env: PortsEnv,
  who: Session,
  account: string,
  given: { body: unknown; now: number },
): Promise<ApiAnswer> {
  if (!isAdmin(env.CONSOLE_ADMINS, who.login)) {
    return bad(403, "動かし方を切り替えられるのは、管理する人だけです");
  }
  const change = parseModeChange(given.body);
  const rows = change === null ? [] : await rowsOf(env, who, account);
  const row = rows.find((r) => r.repository.toLowerCase() === change?.repository.toLowerCase());
  if (change === null || row === undefined) {
    return bad(
      400,
      change === null
        ? "切り替えの中身の形が合いません"
        : "本体の Worker が見ていないリポジトリです",
    );
  }
  if (row.mode === change.mode) return { status: 200, body: { changed: false, mode: row.mode } };
  const found = { change, row, now: given.now };
  return (await refusal(env, account, found)) ?? write(env, who, found);
}
