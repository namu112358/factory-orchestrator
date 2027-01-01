import { askRecheck, askStarts } from "./ask-worker.ts";
import {
  missingCheck,
  parseTargetChange,
  type SavedTarget,
  savedTarget,
  startsMore,
  type TargetChange,
} from "./core/merge-mode.ts";
import { listManaged } from "./managed-list.ts";
import { whenManaged } from "./managers.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { MALFORMED, rowNamed, settingRowsOf, writeSetting } from "./settings-store.ts";

/**
 * 「レビューする対象」（台帳の settings の MERGE_MODE）と、1 日に自動で始める数の上限（AUTO_START_PER_DAY）を、リポジトリごとに選ぶ（docs/design/console.md の「レビューする対象を選ぶ」）。
 * 見るのは、そのリポジトリを GitHub で見られる人、変えるのは、守りが弱まるので、管理する人（managers.ts）だけ
 */
type Row = {
  repository: string;
  settings: string;
  changed_by: string | null;
  changed_at: number | null;
};

/** merge_mode_changes と costs_capped_changes は、もう書かず、「最後に変えた」を出すために読む */
const targetRows = (env: PortsEnv, who: Session, account: string): Promise<Row[]> =>
  settingRowsOf<Row>(env, who, account, {
    columns: ", c.changed_by, c.changed_at",
    join: `LEFT JOIN (
       SELECT repository, changed_by, changed_at,
         ROW_NUMBER() OVER (PARTITION BY repository ORDER BY changed_at DESC, source DESC, id DESC) AS place
       FROM (
         SELECT repository, changed_by, changed_at, 4 AS source, id FROM auto_start_changes
         UNION ALL SELECT repository, changed_by, changed_at, 3, id FROM review_target_changes
         UNION ALL SELECT repository, changed_by, changed_at, 2, id FROM costs_capped_changes
         UNION ALL SELECT repository, changed_by, changed_at, 1, id FROM merge_mode_changes
       )
     ) c ON c.repository = r.repository AND c.place = 1`,
  });

export const listReviewTargets = (
  env: PortsEnv,
  who: Session,
  account: string,
): Promise<ApiAnswer> =>
  listManaged(env, who, account, {
    rows: targetRows,
    chosen: (settings): SavedTarget => {
      const { malformed: _, ...saved } = savedTarget(settings);
      return saved;
    },
  });

/** 書かずに返す答え（書くなら null） */
function unwritten(
  saved: ReturnType<typeof savedTarget>,
  asked: TargetChange,
  limit: number | null,
): ApiAnswer | null {
  if (saved.malformed) return MALFORMED;
  // もう頼んだ値なら、画面が古くても断らない（返事だけが失われた後の送り直し）
  if (saved.value === asked.target && limit === null) {
    return { status: 200, body: { changed: false, target: asked.target } };
  }
  if (saved.value !== asked.shown || saved.per_day !== asked.shown_per_day) {
    return refuse(409, "画面の設定が、今の設定と違います。読み直してください");
  }
  const missing = missingCheck(saved, asked);
  return missing === null ? null : refuse(400, missing);
}

type Written = {
  repository: string;
  by: string;
  now: number;
  saved: SavedTarget;
  to: string;
  /** 変えないなら null */
  limit: number | null;
};

/** 段と上限のうち、変えたものだけの記録 */
function notesOf(env: PortsEnv, { repository, by, now, saved, to, limit }: Written) {
  const note = (table: string, from: string | number | null, value: string | number) =>
    env.DB.prepare(
      `INSERT INTO ${table} (repository, from_value, to_value, changed_by, changed_at)
       SELECT ?1, ?2, ?3, ?4, ?5 WHERE changes() > 0`,
    ).bind(repository, from, value, by.toLowerCase(), now);
  return [
    ...(saved.value === to ? [] : [note("review_target_changes", saved.value, to)]),
    ...(limit === null ? [] : [note("auto_start_changes", saved.per_day, limit)]),
  ];
}

async function change(
  env: PortsEnv,
  who: Session,
  account: string,
  { asked, now, fetch: fetcher }: { asked: TargetChange; now: number; fetch: typeof fetch },
): Promise<ApiAnswer> {
  const { target: to } = asked;
  const row = rowNamed(await targetRows(env, who, account), asked.repository);
  if (row === undefined) return refuse(400, "本体の Worker が見ていないリポジトリです");
  const saved = savedTarget(row.settings);
  const limit = asked.per_day === saved.per_day ? null : asked.per_day;
  const answer = unwritten(saved, asked, limit);
  if (answer !== null) return answer;
  const also = limit === null ? {} : { AUTO_START_PER_DAY: String(limit) };
  const notes = notesOf(env, { repository: row.repository, by: who.login, now, saved, to, limit });
  const failed = await writeSetting(
    env,
    { row, name: "MERGE_MODE", value: to, also, now },
    ...notes,
  );
  if (failed !== null) return failed;
  // 承認の要否は、段だけで決まる
  const given = { repository: row.repository, fetch: fetcher };
  await Promise.all([
    saved.value !== to && askRecheck(env, who, account, given),
    startsMore(saved, asked) && askStarts(env, who, account, given),
  ]);
  return { status: 200, body: { changed: true, target: to } };
}

export const changeReviewTarget = (
  env: PortsEnv,
  who: Session,
  account: string,
  { body, now, fetch: fetcher }: { body: unknown; now: number; fetch: typeof fetch },
): Promise<ApiAnswer> =>
  whenManaged(env, who, account, {
    asked: parseTargetChange(body),
    malformed: "切り替えの中身の形が合いません",
    refused: "レビューする対象を変えられるのは、管理する人だけです",
    run: (asked) => change(env, who, account, { asked, now, fetch: fetcher }),
  });
