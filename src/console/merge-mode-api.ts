import {
  needsLimitsCheck,
  parseTargetChange,
  type SavedTarget,
  savedTarget,
  type TargetChange,
} from "./core/merge-mode.ts";
import { listManaged } from "./managed-list.ts";
import { whenManaged } from "./managers.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { MALFORMED, rowNamed, writeSetting } from "./settings-store.ts";
import { visible } from "./view.ts";

/**
 * 「レビューする対象」（台帳の settings の MERGE_MODE）を、リポジトリごとに選ぶ（docs/design/console.md の「レビューする対象を選ぶ」）。
 * 見るのは、そのリポジトリを GitHub で見られる人、変えるのは、守りが弱まるので、管理する人（managers.ts）だけ
 */
type Row = {
  repository: string;
  settings: string;
  changed_by: string | null;
  changed_at: number | null;
};

/** 前の 2 つの表は、もう書かず、「最後に変えた」を出すために読む */
async function targetRows(env: PortsEnv, who: Session, account: string): Promise<Row[]> {
  const found = await env.DB.prepare(
    `WITH changes AS (
       SELECT repository, changed_by, changed_at, 3 AS source, id FROM review_target_changes
       UNION ALL SELECT repository, changed_by, changed_at, 2, id FROM costs_capped_changes
       UNION ALL SELECT repository, changed_by, changed_at, 1, id FROM merge_mode_changes
     ), latest AS (
       SELECT repository, changed_by, changed_at,
         ROW_NUMBER() OVER (PARTITION BY repository ORDER BY changed_at DESC, source DESC, id DESC) AS place
       FROM changes
     )
     SELECT r.repository, r.settings, c.changed_by, c.changed_at
     FROM repositories r
     LEFT JOIN latest c ON c.repository = r.repository AND c.place = 1
     WHERE lower(r.repository) LIKE ?1 AND ${visible("r.repository", { id: "?2", account: "?3" })}
     ORDER BY r.repository`,
  )
    .bind(`${account}/%`, who.view, account)
    .all<Row>();
  return found.results;
}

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
  { value: from, malformed }: ReturnType<typeof savedTarget>,
  asked: TargetChange,
): ApiAnswer | null {
  if (malformed) return MALFORMED;
  // もう頼んだ値なら、画面が古くても断らない（返事だけが失われた後の送り直し）
  if (from === asked.target) return { status: 200, body: { changed: false, target: from } };
  if (from !== asked.shown) {
    return refuse(409, "画面の設定が、今の設定と違います。読み直してください");
  }
  return needsLimitsCheck(from, asked.target) && !asked.limits_checked
    ? refuse(400, "支払い先の上限を確かめてから、選んでください")
    : null;
}

async function change(
  env: PortsEnv,
  who: Session,
  account: string,
  { asked, now }: { asked: TargetChange; now: number },
): Promise<ApiAnswer> {
  const { target: to } = asked;
  const row = rowNamed(await targetRows(env, who, account), asked.repository);
  if (row === undefined) return refuse(400, "本体の Worker が見ていないリポジトリです");
  const saved = savedTarget(row.settings);
  const answer = unwritten(saved, asked);
  if (answer !== null) return answer;
  const note = env.DB.prepare(
    `INSERT INTO review_target_changes (repository, from_value, to_value, changed_by, changed_at)
     SELECT ?1, ?2, ?3, ?4, ?5 WHERE changes() > 0`,
  ).bind(row.repository, saved.value, to, who.login.toLowerCase(), now);
  const failed = await writeSetting(env, { row, name: "MERGE_MODE", value: to, now }, note);
  return failed ?? { status: 200, body: { changed: true, target: to } };
}

export const changeReviewTarget = (
  env: PortsEnv,
  who: Session,
  account: string,
  { body, now }: { body: unknown; now: number },
): Promise<ApiAnswer> =>
  whenManaged(env, who, account, {
    asked: parseTargetChange(body),
    malformed: "切り替えの中身の形が合いません",
    refused: "レビューする対象を変えられるのは、管理する人だけです",
    run: (asked) => change(env, who, account, { asked, now }),
  });
