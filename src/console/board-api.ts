import { parseSnapshot } from "../flow/core/issue-snapshot.ts";
import { targetOf } from "./ask-worker.ts";
import { boardOf } from "./core/board.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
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

async function boardIn(env: PortsEnv, { repository, mode, ...kept }: Row) {
  const row = { repository, mode };
  const unread = { ...row, read_at: null, manual: null, cards: [] };
  if (kept.recorded === null) return unread;
  const { recorded, read_at } = kept;
  const snapshot = parseSnapshot(kept.snapshot);
  if (snapshot === null) return unread;
  const numbers = snapshot.issues.map(({ issue }) => issue);
  const [reviews, pulls] = await Promise.all([
    reviewsSince(env, recorded, numbers, read_at),
    pullsOf(env, recorded, numbers),
  ]);
  const setting = { mode, autoRefine: snapshot.autoRefine };
  // 今日マージした PR は、まだ読まない（docs/design/console.md の「カンバン」）
  const read = { readAt: read_at, setting, reviews, pulls, merged: [] };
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
  const repositories = await Promise.all(found.results.map((row) => boardIn(env, row)));
  return { status: 200, body: { now, repositories } };
}
