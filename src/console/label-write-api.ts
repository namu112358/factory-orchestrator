import {
  type LabelModelChange,
  labelModelOf,
  type LabelWriteChange,
  labelWriteOf,
  parseLabelModelChange,
  parseLabelWriteChange,
} from "./core/label-write.ts";
import { readManaged } from "./managed-list.ts";
import { whenManaged } from "./managers.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import { NO_TRACE, pullfrogTraces } from "./pullfrog.ts";
import type { Session } from "./session.ts";
import { MALFORMED, rowNamed, whenReady, writeSetting } from "./settings-store.ts";
import { RECORDED } from "./tools.ts";
import { visible } from "./view.ts";

/**
 * Claude API が選んだ見立てのラベルを GitHub に付けるか（台帳の settings の ISSUE_LABEL_WRITE）と、選ぶモデル（ISSUE_LABEL_MODEL）を、リポジトリごとに切り替える
 * （docs/design/console.md の「ラベルを付けるかを切り替える」「ラベル付けのモデル」）。見るのは、そのリポジトリを GitHub で見られる人、
 * 切り替えるのは、管理する人（managers.ts）だけ
 */
type Row = {
  repository: string;
  mode: string;
  settings: string;
  changed_by: string | null;
  changed_at: number | null;
  recorded: string;
};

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

export const listLabelWrites = (env: PortsEnv, who: Session, account: string): Promise<ApiAnswer> =>
  whenReady(async () => {
    const [rows, manages] = await readManaged(env, who, account, rowsOf);
    const traces = await pullfrogTraces(
      env,
      rows.map((r) => r.recorded),
    );
    return {
      status: 200,
      body: {
        // 設定の中身は返さない（この切り替えに要らない値が入っている）
        repositories: rows.map(({ settings, recorded, ...shown }) => ({
          ...shown,
          admin: manages(shown.repository),
          write: labelWriteOf(settings).write,
          model: labelModelOf(settings),
          pullfrog: traces.get(recorded) ?? NO_TRACE,
        })),
      },
    };
  });

type Asked = { repository: string; now: number };

/** 台帳の行を引き、設定を書き換えられる形かを確かめてから、書く */
async function onRow(
  env: PortsEnv,
  who: Session,
  account: string,
  { repository, write }: { repository: string; write: (row: Row) => Promise<ApiAnswer> },
): Promise<ApiAnswer> {
  const rows = await rowsOf(env, who, account);
  const row = rowNamed(rows, repository);
  if (row === undefined) return refuse(400, "本体の Worker が見ていないリポジトリです");
  return labelWriteOf(row.settings).malformed ? MALFORMED : write(row);
}

async function storeWrite(
  env: PortsEnv,
  who: Session,
  row: Row,
  { write, now }: LabelWriteChange & Asked,
): Promise<ApiAnswer> {
  const from = labelWriteOf(row.settings).write;
  if (from === write) return { status: 200, body: { changed: false, write } };
  const note = env.DB.prepare(
    `INSERT INTO label_write_changes (repository, from_write, to_write, changed_by, changed_at)
     SELECT ?1, ?2, ?3, ?4, ?5 WHERE changes() > 0`,
  ).bind(
    row.repository,
    from === null ? null : Number(from),
    Number(write),
    who.login.toLowerCase(),
    now,
  );
  const setting = { row, name: "ISSUE_LABEL_WRITE", value: String(write), now };
  const refused = await writeSetting(env, setting, note);
  return refused ?? { status: 200, body: { changed: true, write } };
}

async function storeModel(
  env: PortsEnv,
  who: Session,
  row: Row,
  { model, now }: LabelModelChange & Asked,
): Promise<ApiAnswer> {
  const from = labelModelOf(row.settings);
  if (from === model) return { status: 200, body: { changed: false, model } };
  const note = env.DB.prepare(
    `INSERT INTO label_model_changes (repository, from_model, to_model, changed_by, changed_at)
     SELECT ?1, ?2, ?3, ?4, ?5 WHERE changes() > 0`,
  ).bind(row.repository, from, model, who.login.toLowerCase(), now);
  const refused = await writeSetting(
    env,
    { row, name: "ISSUE_LABEL_MODEL", value: model, now },
    note,
  );
  return refused ?? { status: 200, body: { changed: true, model } };
}

type Store = (row: Row) => Promise<ApiAnswer>;

/** 付けるかと、モデルの、どちらか 1 つだけの要求を読む */
function askedOf(
  env: PortsEnv,
  who: Session,
  { body, now }: { body: unknown; now: number },
): { repository: string; write: Store } | null {
  const toWrite = parseLabelWriteChange(body);
  const toModel = parseLabelModelChange(body);
  if (toWrite !== null && toModel === null) {
    const write: Store = (row) => storeWrite(env, who, row, { ...toWrite, now });
    return { repository: toWrite.repository, write };
  }
  if (toModel !== null && toWrite === null) {
    const write: Store = (row) => storeModel(env, who, row, { ...toModel, now });
    return { repository: toModel.repository, write };
  }
  return null;
}

export const changeLabelSetting = (
  env: PortsEnv,
  who: Session,
  account: string,
  given: { body: unknown; now: number },
): Promise<ApiAnswer> =>
  whenManaged(env, who, account, {
    asked: askedOf(env, who, given),
    malformed: "切り替えの中身の形が合いません",
    refused: "ラベル付けの設定を変えられるのは、管理する人だけです",
    run: (asked) => onRow(env, who, account, asked),
  });
