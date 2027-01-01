/** 認めるのを待つ分割の案の一覧（docs/design/console.md の「分割の案を認める」）。認めるのは split-approvals-api.ts */

import { type IssueSnapshot, parseSnapshot } from "../flow/core/issue-snapshot.ts";
import { AUTO_APPROVER, AUTO_SPLIT_WAIT_MS, parseSplitPlan } from "../flow/core/split.ts";
import { listable, type SplitFacts, stageOf } from "./core/split-list.ts";
import type { ApiAnswer, PortsEnv } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { whenReady } from "./settings-store.ts";
import { reviewsSince } from "./status-api.ts";
import { visible } from "./view.ts";

type Repository = { repository: string; snapshot: string | null; read_at: number | null };
/** repository: 記録の綴り。台帳の行とは、大文字と小文字が違うことがある */
type Row = SplitFacts & { repository: string; plan_id: string; plan: string };

/** Issue ごとのいちばん新しい案のうち、分け終えていないもの（新しい順は、受け手の SplitStore.latest と同じ） */
async function openPlans(env: PortsEnv, who: Session, account: string, now: number) {
  const { results } = await env.DB.prepare(
    `SELECT s.repository, s.issue, s.plan_id, s.plan, s.proposed_at, s.approved_at, s.lease_until,
       (SELECT MAX(a.created_at) FROM split_approvals a
        WHERE a.repository = lower(s.repository) AND a.issue = s.issue AND a.plan_id = s.plan_id
          AND a.result = 'requested') AS requested_at
     FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY repository, issue
             ORDER BY run DESC, proposed_at DESC, rowid DESC) AS nth FROM issue_splits) s
     WHERE s.nth = 1 AND s.finished_at IS NULL AND s.comment_id IS NOT NULL
       AND (s.approved_by IS NOT ?3 OR s.proposed_at < ?4)
       AND lower(s.repository) LIKE ?5 AND ${visible("s.repository", { id: "?2", account: "?1" })}
     ORDER BY s.issue`,
  )
    .bind(account, who.view, AUTO_APPROVER, now - AUTO_SPLIT_WAIT_MS, `${account}/%`)
    .all<Row>();
  return results;
}

function shown(row: Row, title: string | null, now: number) {
  const read = parseSplitPlan(JSON.parse(row.plan));
  if (!read.ok) {
    console.error("分割の案を読めないので、一覧に出しません", row.issue, read.errors);
    return [];
  }
  const { children, rest = null, covers } = read.plan;
  const { issue, plan_id: plan, proposed_at } = row;
  return [{ issue, title, plan, stage: stageOf(row, now), proposed_at, children, rest, covers }];
}

const keptOf = ({ snapshot: text, read_at: readAt }: Repository) => {
  const snapshot: IssueSnapshot | null = parseSnapshot(text);
  return snapshot === null || readAt === null ? null : { snapshot, readAt };
};

async function splitsIn(env: PortsEnv, at: Repository, rows: readonly Row[], now: number) {
  const [first] = rows;
  if (first === undefined) return { repository: at.repository, splits: [] };
  const kept = keptOf(at);
  const since = Math.min(...rows.map((r) => Math.max(r.proposed_at, kept?.readAt ?? 0)));
  const numbers = rows.map(({ issue }) => issue);
  const reviews = await reviewsSince(env, first.repository, numbers, since);
  const titles = new Map(kept?.snapshot.issues.map(({ issue, title }) => [issue, title]));
  const splits = rows
    .filter((row) => listable(row, kept, reviews.get(row.issue) ?? []))
    .flatMap((row) => shown(row, titles.get(row.issue) ?? null, now));
  return { repository: at.repository, splits };
}

export const listSplits = (
  env: PortsEnv,
  who: Session,
  account: string,
  now: number,
): Promise<ApiAnswer> =>
  whenReady(async () => {
    const [found, plans] = await Promise.all([
      env.DB.prepare(
        `SELECT r.repository, s.snapshot, s.read_at
         FROM repositories r LEFT JOIN issue_snapshots s ON s.repository =
           (SELECT repository FROM issue_snapshots WHERE lower(repository) = lower(r.repository)
            ORDER BY read_at DESC LIMIT 1)
         WHERE lower(r.repository) LIKE ?2 AND ${visible("r.repository", { id: "?3", account: "?1" })}
         ORDER BY r.repository`,
      )
        .bind(account, `${account}/%`, who.view)
        .all<Repository>(),
      openPlans(env, who, account, now),
    ]);
    const byName = Map.groupBy(plans, ({ repository }) => repository.toLowerCase());
    const repositories = await Promise.all(
      found.results.map((at) =>
        splitsIn(env, at, byName.get(at.repository.toLowerCase()) ?? [], now),
      ),
    );
    return { status: 200, body: { repositories } };
  });
