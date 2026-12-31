import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { visible } from "./view.ts";

/** 台帳の設定（repositories の settings）を、管理画面から 1 つだけ書き換えるときの共通の部分 */

const missingTable = (error: unknown): boolean =>
  error instanceof Error && error.message.includes("no such table");

export async function whenReady(run: () => Promise<ApiAnswer>): Promise<ApiAnswer> {
  try {
    return await run();
  } catch (error) {
    if (missingTable(error)) {
      return refuse(503, "D1 のマイグレーションがまだです（docs/runbooks/deploy.md）");
    }
    throw error;
  }
}

export const MALFORMED = refuse(
  409,
  "台帳の設定（settings）が JSON のオブジェクトでないので、書き足せません",
);

export type SettingRow = { repository: string; settings: string };

/** 設定と一緒に読む列（`, ` で始める）と、それを足す JOIN。どちらも SQL にそのまま入るので、外から来た値を入れない */
type Extra = { columns?: string; join?: string };

/** 見られるリポジトリの、台帳の設定（と、一緒に読む列） */
export async function settingRowsOf<R extends SettingRow = SettingRow>(
  env: PortsEnv,
  who: Session,
  account: string,
  { columns = "", join = "" }: Extra = {},
): Promise<R[]> {
  const found = await env.DB.prepare(
    `SELECT r.repository, r.settings${columns} FROM repositories r ${join}
     WHERE lower(r.repository) LIKE ?1 AND ${visible("r.repository", { id: "?2", account: "?3" })}
     ORDER BY r.repository`,
  )
    .bind(`${account}/%`, who.view, account)
    .all<R>();
  return found.results;
}

/** GitHub はリポジトリの名前の大文字と小文字を区別しない */
export const rowNamed = <R extends { repository: string }>(
  rows: readonly R[],
  repository: string,
): R | undefined => rows.find((r) => r.repository.toLowerCase() === repository.toLowerCase());

type Setting = {
  row: { repository: string; settings: string };
  name: string;
  /** null なら、設定を消して、本体の Worker の環境の値に任せる */
  value: string | null;
  /** 一緒に変えないと食い違う、ほかの設定 */
  also?: Readonly<Record<string, string>>;
  now: number;
};

/**
 * 読んでから書くまでの間に設定が変わっていたら、書かない（ほかの設定の書き換えを消さず、記録の「前」も誤らせない）。
 * notes: 変えた記録を残す文。設定を書けたとき（`changes() > 0`）だけ残すように書く（前の文が残せたときだけ、次も残る）
 */
export async function writeSetting(
  env: PortsEnv,
  { row, name, value, also = {}, now }: Setting,
  ...notes: D1PreparedStatement[]
): Promise<ApiAnswer | null> {
  const [updated] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE repositories SET settings = json_patch(settings, ?1), updated_at = ?2
       WHERE repository = ?3 AND settings = ?4`,
    ).bind(JSON.stringify({ [name]: value, ...also }), now, row.repository, row.settings),
    ...notes,
  ]);
  return (updated?.meta.changes ?? 0) === 0
    ? refuse(409, "ほかの人が設定を変えました。読み直してください")
    : null;
}
