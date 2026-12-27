import { type LabelWriteChange, labelWriteOf, parseLabelWriteChange } from "./core/label-write.ts";
import { isAdmin } from "./core/ports-input.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import { NO_TRACE, pullfrogTraces } from "./pullfrog.ts";
import type { Session } from "./session.ts";
import { RECORDED } from "./tools.ts";
import { visible } from "./view.ts";

/**
 * Claude API が選んだ見立てのラベルを GitHub に付けるか（台帳の settings の ISSUE_LABEL_WRITE）を、リポジトリごとに切り替える
 * （docs/design/console.md の「ラベルを付けるかを切り替える」）。見るのは、そのリポジトリを GitHub で見られる人、
 * 切り替えるのは、管理する人（CONSOLE_ADMINS）だけ
 */
type Row = {
  repository: string;
  mode: string;
  settings: string;
  changed_by: string | null;
  changed_at: number | null;
  recorded: string;
};

const missingTable = (error: unknown): boolean =>
  error instanceof Error && error.message.includes("no such table");

const NOT_READY = "D1 のマイグレーションがまだです（docs/runbooks/deploy.md）";

async function rowsOf(env: PortsEnv, who: Session, account: string): Promise<Row[]> {
  const found = await env.DB.prepare(
    `SELECT r.repository, r.mode, r.settings, c.changed_by, c.changed_at, ${RECORDED}
     FROM repositories r
     LEFT JOIN label_write_changes c ON c.id =
       (SELECT MAX(id) FROM label_write_changes WHERE repository = r.repository)
     WHERE lower(r.repository) LIKE ?1 AND ${visible("r.repository", { id: "?2", account: "?3" })}
     ORDER BY r.repository`,
  )
    .bind(`${account}/%`, who.view, account)
    .all<Row>();
  return found.results;
}

async function ready(run: () => Promise<ApiAnswer>): Promise<ApiAnswer> {
  try {
    return await run();
  } catch (error) {
    if (missingTable(error)) return refuse(503, NOT_READY);
    throw error;
  }
}

export const listLabelWrites = (env: PortsEnv, who: Session, account: string): Promise<ApiAnswer> =>
  ready(async () => {
    const rows = await rowsOf(env, who, account);
    const traces = await pullfrogTraces(
      env,
      rows.map((r) => r.recorded),
    );
    return {
      status: 200,
      body: {
        admin: isAdmin(env.CONSOLE_ADMINS, who.login),
        // 設定の中身は返さない（この切り替えに要らない値が入っている）
        repositories: rows.map(({ settings, recorded, ...shown }) => ({
          ...shown,
          write: labelWriteOf(settings).write,
          pullfrog: traces.get(recorded) ?? NO_TRACE,
        })),
      },
    };
  });

/** 読んでから書くまでの間に設定が変わっていたら、書かない（ほかの設定の書き換えを消さず、記録の「前」も誤らせない） */
async function store(
  env: PortsEnv,
  who: Session,
  given: { row: Row; from: boolean | null; write: boolean; now: number },
): Promise<ApiAnswer> {
  const { row, from, write, now } = given;
  const [updated] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE repositories SET settings = json_set(settings, '$.ISSUE_LABEL_WRITE', ?1), updated_at = ?2
       WHERE repository = ?3 AND settings = ?4`,
    ).bind(String(write), now, row.repository, row.settings),
    env.DB.prepare(
      `INSERT INTO label_write_changes (repository, from_write, to_write, changed_by, changed_at)
       SELECT ?1, ?2, ?3, ?4, ?5 WHERE changes() > 0`,
    ).bind(
      row.repository,
      from === null ? null : Number(from),
      Number(write),
      who.login.toLowerCase(),
      now,
    ),
  ]);
  return (updated?.meta.changes ?? 0) === 0
    ? refuse(409, "ほかの人が設定を変えました。読み直してください")
    : { status: 200, body: { changed: true, write } };
}

async function change(
  env: PortsEnv,
  who: Session,
  account: string,
  given: { change: LabelWriteChange; now: number },
): Promise<ApiAnswer> {
  const { repository, write } = given.change;
  const rows = await rowsOf(env, who, account);
  const row = rows.find((r) => r.repository.toLowerCase() === repository.toLowerCase());
  if (row === undefined) return refuse(400, "本体の Worker が見ていないリポジトリです");
  const before = labelWriteOf(row.settings);
  if (before.malformed) {
    return refuse(409, "台帳の設定（settings）が JSON のオブジェクトでないので、書き足せません");
  }
  if (before.write === write) return { status: 200, body: { changed: false, write } };
  return store(env, who, { row, from: before.write, write, now: given.now });
}

export async function changeLabelWrite(
  env: PortsEnv,
  who: Session,
  account: string,
  given: { body: unknown; now: number },
): Promise<ApiAnswer> {
  if (!isAdmin(env.CONSOLE_ADMINS, who.login)) {
    return refuse(403, "ラベルを付けるかを切り替えられるのは、管理する人だけです");
  }
  const asked = parseLabelWriteChange(given.body);
  if (asked === null) return refuse(400, "切り替えの中身の形が合いません");
  return await ready(() => change(env, who, account, { change: asked, now: given.now }));
}
