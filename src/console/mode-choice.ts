import { listManaged } from "./managed-list.ts";
import { whenManaged } from "./managers.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { MALFORMED, rowNamed, settingRowsOf, writeSetting } from "./settings-store.ts";

/** 台帳の settings のモードを 1 つ、画面に出ていた値を確かめて選び、変えた記録を残すときの共通の部分 */

/** table は SQL にそのまま入るので、外から来た値を入れない */
type ModeSetting<M extends string> = {
  name: string;
  /** 変えた記録の表（列は repository・from_mode・to_mode・changed_by・changed_at） */
  table: string;
  /** mode は今の動き、chosen は台帳で選んであるモード（設定が無いか、知らない値なら null） */
  saved: (settings: string) => { mode: M; chosen: M | null; malformed: boolean };
  parse: (body: unknown) => Asked<M> | null;
  /** 管理する人でないときの文 */
  refused: string;
};

type Asked<M extends string> = { repository: string; mode: M; shown: M };

type Row = {
  repository: string;
  settings: string;
  changed_by: string | null;
  changed_at: number | null;
};

const modeRows = (env: PortsEnv, who: Session, account: string, table: string): Promise<Row[]> =>
  settingRowsOf<Row>(env, who, account, {
    columns: ", c.changed_by, c.changed_at",
    join: `LEFT JOIN ${table} c ON c.id =
      (SELECT max(id) FROM ${table} WHERE repository = r.repository)`,
  });

/** 書かずに返す答え（書くなら null） */
function unwritten<M extends string>(
  { mode, chosen, malformed }: ReturnType<ModeSetting<M>["saved"]>,
  asked: Asked<M>,
): ApiAnswer | null {
  if (malformed) return MALFORMED;
  // もう頼んだモードなら、画面が古くても断らない（返事だけが失われた後の送り直し）
  if (chosen === asked.mode) return { status: 200, body: { changed: false, mode } };
  return mode === asked.shown
    ? null
    : refuse(409, "画面の設定が、今の設定と違います。読み直してください");
}

async function change<M extends string>(
  env: PortsEnv,
  who: Session,
  account: string,
  { setting, asked, now }: { setting: ModeSetting<M>; asked: Asked<M>; now: number },
): Promise<ApiAnswer> {
  const { name, table } = setting;
  const row = rowNamed(await modeRows(env, who, account, table), asked.repository);
  if (row === undefined) return refuse(400, "本体の Worker が見ていないリポジトリです");
  const saved = setting.saved(row.settings);
  const answer = unwritten(saved, asked);
  if (answer !== null) return answer;
  const note = env.DB.prepare(
    `INSERT INTO ${table} (repository, from_mode, to_mode, changed_by, changed_at)
     SELECT ?1, ?2, ?3, ?4, ?5 WHERE changes() > 0`,
  ).bind(row.repository, saved.chosen, asked.mode, who.login.toLowerCase(), now);
  const failed = await writeSetting(env, { row, name, value: asked.mode, now }, note);
  return failed ?? { status: 200, body: { changed: true, mode: asked.mode } };
}

type At = [env: PortsEnv, who: Session, account: string];

/** 一覧と切り替え。見るのは見られる人、変えるのは管理する人（managers.ts）だけ */
export const modeChoice = <M extends string>(setting: ModeSetting<M>) => ({
  list: (...at: At): Promise<ApiAnswer> =>
    listManaged(...at, {
      rows: (...rows) => modeRows(...rows, setting.table),
      chosen: (settings) => ({ mode: setting.saved(settings).mode }),
    }),
  change: (...[env, who, account, given]: [...At, { body: unknown; now: number }]) =>
    whenManaged(env, who, account, {
      asked: setting.parse(given.body),
      malformed: "切り替えの中身の形が合いません",
      refused: setting.refused,
      run: (asked) => change(env, who, account, { setting, asked, now: given.now }),
    }),
});
