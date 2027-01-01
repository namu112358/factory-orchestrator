import { parseSnapshot } from "../flow/core/issue-snapshot.ts";
import { jstDay, jstDayStart } from "../flow/core/jst-day.ts";
import { targetOf } from "./ask-worker.ts";
import { boardOf, type MergedPull } from "./core/board.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { spellings } from "./spellings.ts";
import { pullsOf, reviewsSince } from "./status-api.ts";
import { visible } from "./view.ts";

/**
 * カンバン（docs/design/console.md）。画面が短い間隔で読み直すので、読む行の数を抑える
 */
type Kept = {
  /** 記録の綴り。手で足した台帳の行とは、大文字と小文字が違うことがある */
  recorded: string;
  snapshot: string;
  read_at: number;
};
/** 控えの欄はどれも NOT NULL なので、LEFT JOIN で空になるのは、控えの行が無いときの全部だけ */
type Row = { repository: string; mode: string } & (Kept | Record<keyof Kept, null>);

/** merged_at の索引が無いので、番号の大きいほうからこの数だけを読む（docs/design/console.md の「カンバン」） */
const RECENT_PULLS = 300;

/** since からマージした PR。綴りごとに件数を区切るため、綴りの行ごとに 1 つの配列にまとめてから開く */
async function mergedSince(
  env: PortsEnv,
  repository: string,
  since: number,
): Promise<MergedPull[]> {
  const { results } = await env.DB.prepare(
    `WITH RECURSIVE ${spellings("names", "pull_requests")}
     SELECT m.value AS pull FROM names n CROSS JOIN json_each((
       SELECT json_group_array(json_object('pr', t.pr, 'merged_at', t.merged_at,
         'title', (SELECT f.title FROM pull_facts f WHERE f.repository = t.repository AND f.pr = t.pr),
         'issues', json(CASE WHEN t.issue IS NOT NULL THEN json_array(t.issue) ELSE
           (SELECT json_group_array(i.issue) FROM pull_issues i
            WHERE i.repository = t.repository AND i.pr = t.pr) END)))
       FROM (SELECT repository, pr, issue, merged_at FROM pull_requests
             WHERE repository = n.repository ORDER BY pr DESC LIMIT ${RECENT_PULLS}) t
       WHERE t.merged_at >= ?2)) m
     WHERE lower(n.repository) = lower(?1)`,
  )
    .bind(repository, since)
    .all<{ pull: string }>();
  return results.map(({ pull }) => JSON.parse(pull) as MergedPull);
}

async function boardIn(env: PortsEnv, { repository, mode, ...kept }: Row, now: number) {
  const row = { repository, mode };
  const today = jstDayStart(jstDay(now));
  const snapshot = kept.recorded === null ? null : parseSnapshot(kept.snapshot);
  if (kept.recorded === null || snapshot === null) {
    const merged = await mergedSince(env, repository, today);
    const none = { reviews: new Map(), pulls: new Map() };
    const setting = { mode, autoRefine: false };
    const { cards } = boardOf([], { readAt: now, today, setting, ...none, merged });
    return { ...row, read_at: null, manual: null, cards, epics: null, blocks: null, unknown: null };
  }
  const { recorded, read_at } = kept;
  const numbers = snapshot.issues.map(({ issue }) => issue);
  const [reviews, pulls, merged] = await Promise.all([
    reviewsSince(env, recorded, numbers, read_at),
    pullsOf(env, recorded, numbers),
    // 控えの後のマージは、昨日のものも、待っていた Issue を列から外すのに要る
    mergedSince(env, recorded, Math.min(today, read_at)),
  ]);
  const setting = { mode, autoRefine: snapshot.autoRefine };
  const read = { readAt: read_at, today, setting, reviews, pulls, merged };
  return { ...row, read_at, ...boardOf(snapshot.issues, read) };
}

type At = { who: Session; account: string };

/** repository を名指ししなければ、見られるリポジトリの全部 */
export async function showBoard(
  env: PortsEnv,
  at: At,
  { query, now }: { query: URLSearchParams; now: number },
): Promise<ApiAnswer> {
  const asked = query.get("repository");
  if (asked !== null && (await targetOf(env, at.who, at.account, asked)) === null) {
    return refuse(400, "本体の Worker が見ていないリポジトリです");
  }
  const found = await env.DB.prepare(
    `SELECT r.repository, r.mode, s.repository AS recorded, s.snapshot, s.read_at
       FROM repositories r LEFT JOIN issue_snapshots s ON s.repository =
         (SELECT repository FROM issue_snapshots WHERE lower(repository) = lower(r.repository)
          ORDER BY read_at DESC LIMIT 1)
       WHERE lower(r.repository) LIKE ?2 AND (?4 IS NULL OR lower(r.repository) = lower(?4))
         AND ${visible("r.repository", { id: "?3", account: "?1" })}
       ORDER BY r.repository`,
  )
    .bind(at.account, `${at.account}/%`, at.who.view, asked)
    .all<Row>();
  const repositories = await Promise.all(found.results.map((row) => boardIn(env, row, now)));
  return { status: 200, body: { now, repositories } };
}
