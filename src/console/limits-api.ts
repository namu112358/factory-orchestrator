import {
  LIMIT_MALFORMED,
  LIMIT_NAMES,
  type LimitChange,
  limitsOf,
  parseLimitChange,
  totalLimitOf,
} from "./core/limits.ts";
import { parseFacts } from "./core/modes.ts";
import { readManaged } from "./managed-list.ts";
import { whenManaged } from "./managers.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { MALFORMED, rowNamed, whenReady, writeSetting } from "./settings-store.ts";
import { visible } from "./view.ts";

/**
 * 同時に進める Issue の数（台帳の settings の WIP_LIMIT_*）を、リポジトリごとに変える
 * （docs/design/console.md の「同時に進める数を変える」）。見るのは、そのリポジトリを GitHub で見られる人、
 * 変えるのは、費用が増えるので、管理する人（managers.ts）だけ
 */
type Row = {
  repository: string;
  settings: string;
  changed_by: string | null;
  changed_at: number | null;
};

export async function readLimits(env: PortsEnv, who: Session, account: string) {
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
    const [{ rows, base }, manages] = await readManaged(env, who, account, readLimits);
    const { total, known } = totalLimitOf(base);
    return {
      status: 200,
      body: {
        total,
        total_known: known,
        // 設定の中身は返さない（ここに要らない値が入っている）
        repositories: rows.map(({ settings, ...shown }) => ({
          ...shown,
          admin: manages(shown.repository),
          limits: limitsOf(settings, base).limits,
        })),
      },
    };
  });

async function store(
  env: PortsEnv,
  who: Session,
  given: { row: Row; from: number | null; asked: LimitChange; now: number },
): Promise<ApiAnswer> {
  const { row, from, now } = given;
  const { kind, limit } = given.asked;
  const note = env.DB.prepare(
    `INSERT INTO limit_changes (repository, kind, from_limit, to_limit, changed_by, changed_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE changes() > 0`,
  ).bind(row.repository, kind, from, limit, who.login.toLowerCase(), now);
  const setting = { row, name: LIMIT_NAMES[kind], value: String(limit), now };
  const refused = await writeSetting(env, setting, note);
  return refused ?? { status: 200, body: { changed: true, limit } };
}

/** 書かない理由（無ければ null）。もう頼んだ数になっていれば、画面の数が古くても断らない（返事だけが失われた後の送り直し） */
function refusal(
  { limits, saved, malformed }: ReturnType<typeof limitsOf>,
  { kind, limit, shown }: LimitChange,
): ApiAnswer | null {
  if (malformed) return MALFORMED;
  return saved[kind] === limit || limits[kind] === shown
    ? null
    : refuse(409, "画面の数が、今の数と違います。読み直してください");
}

async function change(
  env: PortsEnv,
  who: Session,
  account: string,
  { asked, now }: { asked: LimitChange; now: number },
): Promise<ApiAnswer> {
  const { repository, kind, limit } = asked;
  const { rows, base } = await readLimits(env, who, account);
  const row = rowNamed(rows, repository);
  if (row === undefined) return refuse(400, "本体の Worker が見ていないリポジトリです");
  const current = limitsOf(row.settings, base);
  const refused = refusal(current, asked);
  if (refused !== null) return refused;
  const from = current.saved[kind];
  if (from === limit) return { status: 200, body: { changed: false, limit } };
  return store(env, who, { row, from, asked, now });
}

export const changeLimit = (
  env: PortsEnv,
  who: Session,
  account: string,
  given: { body: unknown; now: number },
): Promise<ApiAnswer> =>
  whenManaged(env, who, account, {
    asked: parseLimitChange(given.body),
    malformed: LIMIT_MALFORMED,
    refused: "同時に進める数を変えられるのは、管理する人だけです",
    run: (asked) => change(env, who, account, { asked, now: given.now }),
  });
