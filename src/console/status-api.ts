import {
  type IssueSnapshot,
  parseRetry,
  parseReviewed,
  parseSnapshot,
} from "../flow/core/issue-snapshot.ts";
import { login } from "../flow/core/person.ts";
import { slotOf, waitSlotOf } from "./core/limits.ts";
import { gateRetryOf, type Review, standingOf, withReviews } from "./core/standing.ts";
import type { ApiAnswer, PortsEnv } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { spellings } from "./spellings.ts";
import { visible } from "./view.ts";

/**
 * 「Issue の状況」（docs/design/console.md）。本体の Worker が毎時置く控え（issue_snapshots）に、その後の見直しの記録（plan_shadow）を重ねる
 */
type Row = {
  repository: string;
  /** 記録の綴り。手で足した台帳の行とは、大文字と小文字が違うことがある（watchedRepositories） */
  recorded: string | null;
  mode: string;
  snapshot: string | null;
  read_at: number | null;
  last_fired_at: number | null;
  /** 直近の突き合わせの記録。無ければ null */
  last_run: string | null;
};

/** 直近の突き合わせと見る長さ。止まった後に、古い失敗を出し続けない */
const RECENT_RUN_MS = 3 * 60 * 60 * 1000;

/** Issue ごとに索引（plan_shadow_issue_at）で引く。リポジトリだけで引くと、過ぎた見直しを全部読む */
export async function reviewsSince(
  env: PortsEnv,
  repository: string,
  issues: readonly number[],
  readAt: number,
): Promise<Map<number, Review[]>> {
  const found = await env.DB.prepare(
    `SELECT s.issue, s.phase, s.wait, s.at,
       (SELECT a.value FROM json_each(s.actions) a
        WHERE json_extract(a.value, '$.type') IN ('update-branch', 'gates-settled') LIMIT 1) AS moved
     FROM json_each(?1) asked
       CROSS JOIN plan_shadow s ON s.repository = ?2 AND s.issue = asked.value AND s.at > ?3
     WHERE s.engine = 'plan' AND s.outcome = 'ok' ORDER BY s.at`,
  )
    .bind(JSON.stringify(issues), repository, readAt)
    .all<{
      issue: number;
      phase: string | null;
      wait: string | null;
      at: number;
      moved: string | null;
    }>();
  const reviews = new Map<number, Review[]>();
  for (const row of found.results) {
    const list = reviews.get(row.issue) ?? [];
    list.push({ ...parseReviewed(row), at: row.at, retry: parseRetry(row.moved) });
    reviews.set(row.issue, list);
  }
  return reviews;
}

/** Issue ごとの PR。いくつもあれば、開いているもの、無ければ最新のもの */
export async function pullsOf(
  env: PortsEnv,
  repository: string,
  issues: readonly number[],
): Promise<Map<number, number>> {
  const { results } = await env.DB.prepare(
    `WITH RECURSIVE ${spellings("names", "pull_requests")}
     SELECT t.issue, t.pr FROM json_each(?1) asked CROSS JOIN names n
       CROSS JOIN pull_requests t ON t.repository = n.repository AND t.issue = asked.value
     WHERE lower(n.repository) = lower(?2)
     ORDER BY t.closed_at IS NULL AND t.merged_at IS NULL, t.pr`,
  )
    .bind(JSON.stringify(issues), repository)
    .all<{ issue: number; pr: number }>();
  return new Map(results.map(({ issue, pr }) => [issue, pr]));
}

async function standingsOf(
  env: PortsEnv,
  { recorded, mode, readAt }: { recorded: string; mode: string; readAt: number },
  snapshot: IssueSnapshot,
) {
  const numbers = snapshot.issues.map((i) => i.issue);
  const [reviews, pulls] = await Promise.all([
    reviewsSince(env, recorded, numbers, readAt),
    pullsOf(env, recorded, numbers),
  ]);
  const setting = { mode, autoRefine: snapshot.autoRefine };
  return snapshot.issues.flatMap((listed) => {
    const issue = withReviews(listed, reviews.get(listed.issue) ?? []);
    if (issue === null) return [];
    const { title, since } = issue;
    const retry_at = gateRetryOf(issue, setting)?.nextAt ?? null;
    const slot = slotOf(issue, setting);
    const waits_slot = waitSlotOf(issue, setting);
    // bot は持ち主と読まない。本体は作った人を持ち主にするが、担当者がいる Issue の控えには作った人が無い
    const owner = login(issue.people[0]);
    const pr = pulls.get(issue.issue) ?? null;
    const at = { issue: issue.issue, title, since, retry_at, slot, waits_slot, owner, pr };
    return [{ ...at, ...standingOf(issue, setting) }];
  });
}

async function statusOf(
  env: PortsEnv,
  { snapshot: text, recorded, last_run, ...rest }: Row,
  now: number,
) {
  const row = { ...rest, list_unread: last_run !== null && last_run !== "ok" };
  const snapshot = parseSnapshot(text);
  if (snapshot === null || recorded === null || row.read_at === null) {
    return { ...row, read_at: null, stopped_until: null, issues: [] };
  }
  const from = { recorded, mode: row.mode, readAt: row.read_at };
  const issues = await standingsOf(env, from, snapshot);
  const until = snapshot.stoppedUntil;
  return { ...row, stopped_until: until !== null && until > now ? until : null, issues };
}

export async function showStatus(
  env: PortsEnv,
  who: Session,
  account: string,
  now: number,
): Promise<ApiAnswer> {
  const found = await env.DB.prepare(
    `SELECT r.repository, r.mode, s.repository AS recorded, s.snapshot, s.read_at,
       (SELECT MAX(fired_at) FROM runs WHERE repository = s.repository) AS last_fired_at,
       (SELECT status FROM reconcile_runs
        WHERE window_at > ?4 AND lower(repository) = lower(r.repository)
        ORDER BY window_at DESC, finished_at DESC LIMIT 1) AS last_run
     FROM repositories r LEFT JOIN issue_snapshots s ON s.repository =
       (SELECT repository FROM issue_snapshots WHERE lower(repository) = lower(r.repository)
        ORDER BY read_at DESC LIMIT 1)
     WHERE lower(r.repository) LIKE ?2 AND ${visible("r.repository", { id: "?3", account: "?1" })}
     ORDER BY r.repository`,
  )
    .bind(account, `${account}/%`, who.view, now - RECENT_RUN_MS)
    .all<Row>();
  const repositories = await Promise.all(found.results.map((row) => statusOf(env, row, now)));
  return { status: 200, body: { repositories } };
}
