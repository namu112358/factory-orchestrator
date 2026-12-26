import { parseReviewed, parseSnapshot, type Reviewed } from "../flow/core/issue-snapshot.ts";
import { standingOf, withReviews } from "./core/standing.ts";
import type { ApiAnswer, PortsEnv } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { visible } from "./view.ts";

/**
 * 今の状況（docs/design/console.md）。本体の Worker が毎時置く控え（issue_snapshots）に、その後の見直しの記録（plan_shadow）を重ねる
 */
type Row = {
  repository: string;
  mode: string;
  snapshot: string | null;
  read_at: number | null;
  last_fired_at: number | null;
};

type Review = Reviewed & { at: number };

/** Issue ごとに索引（plan_shadow_issue_at）で引く。リポジトリだけで引くと、過ぎた見直しを全部読む */
async function reviewsSince(
  env: PortsEnv,
  repository: string,
  issues: readonly number[],
  readAt: number,
): Promise<Map<number, Review[]>> {
  const found = await env.DB.prepare(
    `SELECT s.issue, s.phase, s.wait, s.at FROM json_each(?1) asked
       CROSS JOIN plan_shadow s ON s.repository = ?2 AND s.issue = asked.value AND s.at > ?3
     WHERE s.engine = 'plan' AND s.outcome = 'ok' ORDER BY s.at`,
  )
    .bind(JSON.stringify(issues), repository, readAt)
    .all<{ issue: number; phase: string | null; wait: string | null; at: number }>();
  const reviews = new Map<number, Review[]>();
  for (const row of found.results) {
    const list = reviews.get(row.issue) ?? [];
    list.push({ ...parseReviewed(row), at: row.at });
    reviews.set(row.issue, list);
  }
  return reviews;
}

async function statusOf(env: PortsEnv, { snapshot: text, ...row }: Row) {
  const snapshot = parseSnapshot(text);
  if (snapshot === null || row.read_at === null) return { ...row, read_at: null, issues: [] };
  const numbers = snapshot.issues.map((i) => i.issue);
  const reviews = await reviewsSince(env, row.repository, numbers, row.read_at);
  const setting = { mode: row.mode, autoRefine: snapshot.autoRefine };
  const issues = snapshot.issues.flatMap((listed) => {
    const issue = withReviews(listed, reviews.get(listed.issue) ?? []);
    if (issue === null) return [];
    const { title, since } = issue;
    return [{ issue: issue.issue, title, since, ...standingOf(issue, setting) }];
  });
  return { ...row, issues };
}

export async function showStatus(env: PortsEnv, who: Session, account: string): Promise<ApiAnswer> {
  const found = await env.DB.prepare(
    `SELECT r.repository, r.mode, s.snapshot, s.read_at,
       (SELECT MAX(fired_at) FROM runs WHERE repository = r.repository) AS last_fired_at
     FROM repositories r LEFT JOIN issue_snapshots s ON s.repository = r.repository
     WHERE lower(r.repository) LIKE ?2 AND ${visible("r.repository", { id: "?3", account: "?1" })}
     ORDER BY r.repository`,
  )
    .bind(account, `${account}/%`, who.view)
    .all<Row>();
  const repositories = await Promise.all(found.results.map((row) => statusOf(env, row)));
  return { status: 200, body: { repositories } };
}
