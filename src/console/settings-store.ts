import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";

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

/** GitHub はリポジトリの名前の大文字と小文字を区別しない */
export const rowNamed = <R extends { repository: string }>(
  rows: readonly R[],
  repository: string,
): R | undefined => rows.find((r) => r.repository.toLowerCase() === repository.toLowerCase());

type Setting = {
  row: { repository: string; settings: string };
  name: string;
  value: string;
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
      `UPDATE repositories SET settings = json_patch(json_set(settings, '$.' || ?1, ?2), ?6), updated_at = ?3
       WHERE repository = ?4 AND settings = ?5`,
    ).bind(name, value, now, row.repository, row.settings, JSON.stringify(also)),
    ...notes,
  ]);
  return (updated?.meta.changes ?? 0) === 0
    ? refuse(409, "ほかの人が設定を変えました。読み直してください")
    : null;
}
