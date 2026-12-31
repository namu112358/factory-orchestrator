import type { MergeMode } from "../flow/core/change-class.ts";
import {
  type CostsCappedChange,
  type MergeModeChange,
  parseCostsCappedChange,
  parseMergeModeChange,
  savedCostsCapped,
  savedMergeMode,
} from "./core/merge-mode.ts";
import { listManaged } from "./managed-list.ts";
import { whenManaged } from "./managers.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { MALFORMED, rowNamed, writeSetting } from "./settings-store.ts";
import { visible } from "./view.ts";

/**
 * Merge Mode（台帳の settings の MERGE_MODE）と、支払い先の上限の印（COSTS_CAPPED）を、リポジトリごとに選ぶ
 * （docs/design/console.md の「Merge Mode を選ぶ」）。別の道にするのは、印の記録の表がまだ無い D1 でも、Merge Mode は変えられるようにするため。
 * 見るのは、そのリポジトリを GitHub で見られる人、変えるのは、どちらも守りが弱まるので、管理する人（managers.ts）だけ
 */
type Row = {
  repository: string;
  settings: string;
  changed_by: string | null;
  changed_at: number | null;
};

const rowsWith =
  (changes: "merge_mode_changes" | "costs_capped_changes") =>
  async (env: PortsEnv, who: Session, account: string): Promise<Row[]> => {
    const found = await env.DB.prepare(
      `SELECT r.repository, r.settings, c.changed_by, c.changed_at
       FROM repositories r
       LEFT JOIN ${changes} c ON c.id =
         (SELECT MAX(id) FROM ${changes} WHERE repository = r.repository)
       WHERE lower(r.repository) LIKE ?1 AND ${visible("r.repository", { id: "?2", account: "?3" })}
       ORDER BY r.repository`,
    )
      .bind(`${account}/%`, who.view, account)
      .all<Row>();
    return found.results;
  };

const modeRows = rowsWith("merge_mode_changes");
const costsRows = rowsWith("costs_capped_changes");

export const listMergeModes = (env: PortsEnv, who: Session, account: string): Promise<ApiAnswer> =>
  listManaged(env, who, account, {
    rows: modeRows,
    chosen: (settings) => ({ merge_mode: savedMergeMode(settings).mode }),
  });

const UNKNOWN = refuse(400, "本体の Worker が見ていないリポジトリです");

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
  const rows = await modeRows(env, who, account);
  const row = rowNamed(rows, repository);
  if (row === undefined) return UNKNOWN;
  const saved = savedMergeMode(row.settings);
  const refused = refusal(saved, asked);
  if (refused !== null) return refused;
  const from = saved.mode;
  if (from === to) return { status: 200, body: { changed: false, merge_mode: to } };
  return store(env, who, { row, from, to, now });
}

type Switch<Asked> = {
  parse: (body: unknown) => Asked | null;
  refused: string;
  run: (
    env: PortsEnv,
    who: Session,
    account: string,
    given: { asked: Asked; now: number },
  ) => Promise<ApiAnswer>;
};

const switching =
  <Asked extends { repository: string }>({ parse, refused, run }: Switch<Asked>) =>
  (
    env: PortsEnv,
    who: Session,
    account: string,
    { body, now }: { body: unknown; now: number },
  ): Promise<ApiAnswer> =>
    whenManaged(env, who, account, {
      asked: parse(body),
      malformed: "切り替えの中身の形が合いません",
      refused,
      run: (asked) => run(env, who, account, { asked, now }),
    });

export const changeMergeMode = switching({
  parse: parseMergeModeChange,
  refused: "Merge Mode を変えられるのは、管理する人だけです",
  run: change,
});

export const listCostsCapped = (env: PortsEnv, who: Session, account: string): Promise<ApiAnswer> =>
  listManaged(env, who, account, {
    rows: costsRows,
    chosen: (settings) => ({ on: savedCostsCapped(settings).on }),
  });

async function turnCostsCapped(
  env: PortsEnv,
  who: Session,
  account: string,
  { asked: { repository, on }, now }: { asked: CostsCappedChange; now: number },
): Promise<ApiAnswer> {
  const row = rowNamed(await costsRows(env, who, account), repository);
  if (row === undefined) return UNKNOWN;
  const before = savedCostsCapped(row.settings);
  if (before.malformed) return MALFORMED;
  if (before.on === on) return { status: 200, body: { changed: false, on } };
  const from = before.saved ? Number(before.on) : null;
  const note = env.DB.prepare(
    `INSERT INTO costs_capped_changes (repository, from_on, to_on, changed_by, changed_at)
     SELECT ?1, ?2, ?3, ?4, ?5 WHERE changes() > 0`,
  ).bind(row.repository, from, Number(on), who.login.toLowerCase(), now);
  const setting = { row, name: "COSTS_CAPPED", value: String(on), now };
  const refused = await writeSetting(env, setting, note);
  return refused ?? { status: 200, body: { changed: true, on } };
}

export const changeCostsCapped = switching({
  parse: parseCostsCappedChange,
  refused: "支払い先の上限の印を入・切できるのは、管理する人だけです",
  run: turnCostsCapped,
});
