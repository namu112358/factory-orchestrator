import {
  LIMIT_NAMES,
  type LimitChange,
  limitsOf,
  parseLimitChange,
  totalLimitOf,
} from "./core/limits.ts";
import { parseFacts } from "./core/modes.ts";
import { isAdmin } from "./core/ports-input.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { CONFLICT, MALFORMED, whenReady, writeSetting } from "./settings-store.ts";
import { visible } from "./view.ts";

/**
 * 同時に進める Issue の数（台帳の settings の WIP_LIMIT_*）を、リポジトリごとに変える
 * （docs/design/console.md の「同時に進める数を変える」）。見るのは、そのリポジトリを GitHub で見られる人、
 * 変えるのは、費用が増えるので、管理する人（CONSOLE_ADMINS）だけ
 */
type Row = {
  repository: string;
  settings: string;
  changed_by: string | null;
  changed_at: number | null;
};

async function read(env: PortsEnv, who: Session, account: string) {
  const [rows, status] = await Promise.all([
    env.DB.prepare(
      `SELECT r.repository, r.settings, c.changed_by, c.changed_at
       FROM repositories r
       LEFT JOIN limit_changes c ON c.id =
         (SELECT MAX(id) FROM limit_changes WHERE repository = r.repository)
       WHERE lower(r.repository) LIKE ?1 AND ${visible("r.repository", { id: "?2", account: "?3" })}
       ORDER BY r.repository`,
    )
      .bind(`${account}/%`, who.view, account)
      .all<Row>(),
    env.DB.prepare("SELECT facts FROM worker_status WHERE account = ?")
      .bind(account)
      .first<{ facts: string }>(),
  ]);
  return { rows: rows.results, base: parseFacts(status?.facts)?.limits ?? null };
}

export const listLimits = (env: PortsEnv, who: Session, account: string): Promise<ApiAnswer> =>
  whenReady(async () => {
    const { rows, base } = await read(env, who, account);
    return {
      status: 200,
      body: {
        admin: isAdmin(env.CONSOLE_ADMINS, who.login),
        total: totalLimitOf(base),
        // 設定の中身は返さない（ここに要らない値が入っている）
        repositories: rows.map(({ settings, ...shown }) => ({
          ...shown,
          limits: limitsOf(settings, base).limits,
        })),
      },
    };
  });

async function change(
  env: PortsEnv,
  who: Session,
  account: string,
  { asked, now }: { asked: LimitChange; now: number },
): Promise<ApiAnswer> {
  const { repository, kind, limit } = asked;
  const { rows, base } = await read(env, who, account);
  const row = rows.find((r) => r.repository.toLowerCase() === repository.toLowerCase());
  if (row === undefined) return refuse(400, "本体の Worker が見ていないリポジトリです");
  const { limits, saved, malformed } = limitsOf(row.settings, base);
  if (malformed) return MALFORMED;
  const from = saved[kind];
  if (from === limit) return { status: 200, body: { changed: false, limit } };
  if (limits[kind] !== asked.shown) return CONFLICT;
  const note = env.DB.prepare(
    `INSERT INTO limit_changes (repository, kind, from_limit, to_limit, changed_by, changed_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE changes() > 0`,
  ).bind(row.repository, kind, from, limit, who.login.toLowerCase(), now);
  const setting = { row, name: LIMIT_NAMES[kind], value: String(limit), now };
  return (
    (await writeSetting(env, setting, note)) ?? { status: 200, body: { changed: true, limit } }
  );
}

export async function changeLimit(
  env: PortsEnv,
  who: Session,
  account: string,
  given: { body: unknown; now: number },
): Promise<ApiAnswer> {
  if (!isAdmin(env.CONSOLE_ADMINS, who.login)) {
    return refuse(403, "同時に進める数を変えられるのは、管理する人だけです");
  }
  const asked = parseLimitChange(given.body);
  if (asked === null) return refuse(400, "数の形が合いません（1 から 10 の整数）");
  return await whenReady(() => change(env, who, account, { asked, now: given.now }));
}
