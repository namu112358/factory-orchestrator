import { type LocalCiChange, parseLocalCiChange, savedLocalCi } from "./core/local-ci.ts";
import { listManaged } from "./managed-list.ts";
import { whenManaged } from "./managers.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { MALFORMED, rowNamed, settingRowsOf, writeSetting } from "./settings-store.ts";

/**
 * 手元の検査の記録の扱い（台帳の settings の LOCAL_CI_MODE）を、リポジトリごとに選ぶ
 * （docs/design/console.md の「手元の検査（Local CI）を選ぶ」）。見るのは、そのリポジトリを GitHub で見られる人、
 * 変えるのは、全員の push が断られうるので、管理する人（managers.ts）だけ
 */
type Row = {
  repository: string;
  settings: string;
  changed_by: string | null;
  changed_at: number | null;
};

const modeRows = (env: PortsEnv, who: Session, account: string): Promise<Row[]> =>
  settingRowsOf<Row>(env, who, account, {
    columns: ", c.changed_by, c.changed_at",
    join: `LEFT JOIN local_ci_mode_changes c ON c.id =
      (SELECT max(id) FROM local_ci_mode_changes WHERE repository = r.repository)`,
  });

export const listLocalCi = (env: PortsEnv, who: Session, account: string): Promise<ApiAnswer> =>
  listManaged(env, who, account, {
    rows: modeRows,
    chosen: (settings) => ({ mode: savedLocalCi(settings).mode }),
  });

/** 書かずに返す答え（書くなら null） */
function unwritten(
  { mode, chosen, malformed }: ReturnType<typeof savedLocalCi>,
  asked: LocalCiChange,
): ApiAnswer | null {
  if (malformed) return MALFORMED;
  // もう頼んだモードなら、画面が古くても断らない（返事だけが失われた後の送り直し）
  if (chosen === asked.mode) return { status: 200, body: { changed: false, mode } };
  return mode === asked.shown
    ? null
    : refuse(409, "画面の設定が、今の設定と違います。読み直してください");
}

async function change(
  env: PortsEnv,
  who: Session,
  account: string,
  { asked, now }: { asked: LocalCiChange; now: number },
): Promise<ApiAnswer> {
  const row = rowNamed(await modeRows(env, who, account), asked.repository);
  if (row === undefined) return refuse(400, "本体の Worker が見ていないリポジトリです");
  const saved = savedLocalCi(row.settings);
  const answer = unwritten(saved, asked);
  if (answer !== null) return answer;
  const note = env.DB.prepare(
    `INSERT INTO local_ci_mode_changes (repository, from_mode, to_mode, changed_by, changed_at)
     SELECT ?1, ?2, ?3, ?4, ?5 WHERE changes() > 0`,
  ).bind(row.repository, saved.chosen, asked.mode, who.login.toLowerCase(), now);
  const setting = { row, name: "LOCAL_CI_MODE", value: asked.mode, now };
  const failed = await writeSetting(env, setting, note);
  return failed ?? { status: 200, body: { changed: true, mode: asked.mode } };
}

export const changeLocalCi = (
  env: PortsEnv,
  who: Session,
  account: string,
  given: { body: unknown; now: number },
): Promise<ApiAnswer> =>
  whenManaged(env, who, account, {
    asked: parseLocalCiChange(given.body),
    malformed: "切り替えの中身の形が合いません",
    refused: "手元の検査の設定を変えられるのは、管理する人だけです",
    run: (asked) => change(env, who, account, { asked, now: given.now }),
  });
