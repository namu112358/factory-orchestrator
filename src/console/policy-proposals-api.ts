import { parseSnapshot } from "../flow/core/issue-snapshot.ts";
import { readManaged } from "./managed-list.ts";
import type { ApiAnswer, PortsEnv } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { whenReady } from "./settings-store.ts";
import { visible } from "./view.ts";

/**
 * 承認を待つ方針の案と、承認した方針の一覧（docs/design/console.md の「方針の案」）。案は、本体の Worker が D1 に写したものを読む。
 * 承認は policy-approvals-api.ts
 */
type Repository = { repository: string; snapshot: string | null; read_at: number | null };
type Proposal = {
  repository: string;
  issue: number;
  comment_id: number;
  text: string;
  author: string | null;
  updated_at: number;
};
type Approval = {
  repository: string;
  id: string;
  issue: number;
  text: string;
  approved_by: string;
  approved_at: number;
  expires_at: number;
  revoked_at: number | null;
  revoked_by: string | null;
  comment_id: number | null;
  active: number;
};

/**
 * Issue ごとの、いちばん新しい案。
 * MAX を 1 つだけ使うと、SQLite は、ほかの列もその行（いちばん新しい案）から取る
 */
export const LATEST_PROPOSALS = `(SELECT lower(repository) AS repository, issue,
    MAX(comment_id) AS comment_id, text, author, updated_at
  FROM policy_proposals WHERE text IS NOT NULL GROUP BY lower(repository), issue)`;

/** 承認が有効か。`now` は、バインドの番号（`?1` など） */
export const activeApproval = (now: string): string =>
  `(revoked_at IS NULL AND expires_at > ${now})`;

/** 今の文のまま承認してあり、まだ有効な案は、待っている案に数えない */
export async function readPolicies(env: PortsEnv, who: Session, account: string, now: number) {
  const seen = visible("p.repository", { id: "?2", account: "?1" });
  const [repositories, proposals, approvals] = await Promise.all([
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
    env.DB.prepare(
      `SELECT p.* FROM ${LATEST_PROPOSALS} p
       WHERE ${seen} AND NOT EXISTS (SELECT 1 FROM policy_approvals a
         WHERE a.repository = p.repository AND a.issue = p.issue AND a.text = p.text
           AND ${activeApproval("?3")})
       ORDER BY p.issue`,
    )
      .bind(account, who.view, now)
      .all<Proposal>(),
    env.DB.prepare(
      `SELECT repository, id, issue, text, approved_by, approved_at, expires_at, revoked_at,
         revoked_by, comment_id, ${activeApproval("?3")} AS active FROM policy_approvals p
       WHERE ${seen} ORDER BY p.approved_at DESC, p.id`,
    )
      .bind(account, who.view, now)
      .all<Approval>(),
  ]);
  return {
    repositories: repositories.results,
    proposals: proposals.results,
    approvals: approvals.results,
  };
}

/** 控えに無い Issue は閉じている。控えが案より古ければ、控えの後に開いた Issue かもしれないので、閉じたと決めない */
export function closedIn({ snapshot, read_at }: Repository): (proposal: Proposal) => boolean {
  const listed = parseSnapshot(snapshot)?.issues;
  if (listed === undefined || read_at === null) return () => false;
  const open = new Set(listed.map(({ issue }) => issue));
  return ({ issue, updated_at }) => updated_at < read_at && !open.has(issue);
}

/** そのリポジトリ（小文字）の行を、リポジトリの名前を除いて返す */
const rowsIn = <R extends { repository: string }>(rows: readonly R[], name: string) =>
  rows.flatMap(({ repository, ...row }) => (repository === name ? [row] : []));

export const listPolicies = (
  env: PortsEnv,
  who: Session,
  account: string,
  now: number,
): Promise<ApiAnswer> =>
  whenReady(async () => {
    const [found, manages] = await readManaged(env, who, account, (...at) =>
      readPolicies(...at, now),
    );
    const repositories = found.repositories.map((row) => {
      const name = row.repository.toLowerCase();
      const closed = closedIn(row);
      return {
        repository: row.repository,
        admin: manages(row.repository),
        proposals: rowsIn(
          found.proposals.filter((p) => !closed(p)),
          name,
        ),
        approvals: rowsIn(found.approvals, name).map((a) => ({ ...a, active: a.active === 1 })),
      };
    });
    return { status: 200, body: { repositories } };
  });
