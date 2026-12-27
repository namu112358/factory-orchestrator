import type { MergeMode } from "../flow/core/change-class.ts";
import { type MergeModeChange, parseMergeModeChange, savedMergeMode } from "./core/merge-mode.ts";
import { isAdmin } from "./core/ports-input.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { MALFORMED, whenReady, writeSetting } from "./settings-store.ts";
import { visible } from "./view.ts";

/**
 * Merge Mode（台帳の settings の MERGE_MODE）を、リポジトリごとに選ぶ（docs/design/console.md の「Merge Mode を選ぶ」）。
 * 見るのは、そのリポジトリを GitHub で見られる人、変えるのは、自律型にすると守りが弱まるので、管理する人（CONSOLE_ADMINS）だけ
 */
type Row = {
  repository: string;
  settings: string;
  changed_by: string | null;
  changed_at: number | null;
};

async function rowsOf(env: PortsEnv, who: Session, account: string): Promise<Row[]> {
  const found = await env.DB.prepare(
    `SELECT r.repository, r.settings, c.changed_by, c.changed_at
     FROM repositories r
     LEFT JOIN merge_mode_changes c ON c.id =
       (SELECT MAX(id) FROM merge_mode_changes WHERE repository = r.repository)
     WHERE lower(r.repository) LIKE ?1 AND ${visible("r.repository", { id: "?2", account: "?3" })}
     ORDER BY r.repository`,
  )
    .bind(`${account}/%`, who.view, account)
    .all<Row>();
  return found.results;
}

export const listMergeModes = (env: PortsEnv, who: Session, account: string): Promise<ApiAnswer> =>
  whenReady(async () => {
    const rows = await rowsOf(env, who, account);
    return {
      status: 200,
      body: {
        admin: isAdmin(env.CONSOLE_ADMINS, who.login),
        // 設定の中身は返さない（ここに要らない値が入っている）
        repositories: rows.map(({ settings, ...shown }) => ({
          ...shown,
          merge_mode: savedMergeMode(settings).mode,
        })),
      },
    };
  });

async function store(
  env: PortsEnv,
  who: Session,
  given: { row: Row; from: MergeMode | null; to: MergeMode; now: number },
): Promise<ApiAnswer> {
  const { row, from, to, now } = given;
  const note = env.DB.prepare(
    `INSERT INTO merge_mode_changes (repository, from_mode, to_mode, changed_by, changed_at)
     SELECT ?1, ?2, ?3, ?4, ?5 WHERE changes() > 0`,
  ).bind(row.repository, from, to, who.login.toLowerCase(), now);
  const refused = await writeSetting(env, { row, name: "MERGE_MODE", value: to, now }, note);
  return refused ?? { status: 200, body: { changed: true, merge_mode: to } };
}

/** 書かない理由（無ければ null）。もう頼んだ型なら、画面が古くても断らない（返事だけが失われた後の送り直し） */
function refusal(
  { mode, malformed }: ReturnType<typeof savedMergeMode>,
  { merge_mode: to, shown }: MergeModeChange,
): ApiAnswer | null {
  if (malformed) return MALFORMED;
  return mode === to || mode === shown
    ? null
    : refuse(409, "画面の型が、今の型と違います。読み直してください");
}

async function change(
  env: PortsEnv,
  who: Session,
  account: string,
  { asked, now }: { asked: MergeModeChange; now: number },
): Promise<ApiAnswer> {
  const { repository, merge_mode: to } = asked;
  const rows = await rowsOf(env, who, account);
  const row = rows.find((r) => r.repository.toLowerCase() === repository.toLowerCase());
  if (row === undefined) return refuse(400, "本体の Worker が見ていないリポジトリです");
  const saved = savedMergeMode(row.settings);
  const refused = refusal(saved, asked);
  if (refused !== null) return refused;
  const from = saved.mode;
  if (from === to) return { status: 200, body: { changed: false, merge_mode: to } };
  return store(env, who, { row, from, to, now });
}

export async function changeMergeMode(
  env: PortsEnv,
  who: Session,
  account: string,
  given: { body: unknown; now: number },
): Promise<ApiAnswer> {
  if (!isAdmin(env.CONSOLE_ADMINS, who.login)) {
    return refuse(403, "Merge Mode を変えられるのは、管理する人だけです");
  }
  const asked = parseMergeModeChange(given.body);
  if (asked === null) return refuse(400, "切り替えの中身の形が合いません");
  return await whenReady(() => change(env, who, account, { asked, now: given.now }));
}
