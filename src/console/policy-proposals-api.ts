import { parseSnapshot } from "../flow/core/issue-snapshot.ts";
import { readManaged } from "./managers.ts";
import type { ApiAnswer, PortsEnv } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { whenReady } from "./settings-store.ts";
import { visible } from "./view.ts";

/** 承認を待つ方針の案の一覧（docs/design/console.md の「方針の案」）。本体の Worker が D1 に写したものを読む */
type Repository = { repository: string; snapshot: string | null; read_at: number | null };
type Proposal = {
  repository: string;
  issue: number;
  comment_id: number;
  text: string;
  author: string | null;
  updated_at: number;
};

async function readProposals(env: PortsEnv, who: Session, account: string) {
  const [repositories, proposals] = await Promise.all([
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
    // MAX を 1 つだけ使うと、SQLite は、ほかの列もその行（いちばん新しい案）から取る
    env.DB.prepare(
      `SELECT lower(p.repository) AS repository, p.issue, MAX(p.comment_id) AS comment_id,
         p.text, p.author, p.updated_at
       FROM policy_proposals p
       WHERE p.text IS NOT NULL AND ${visible("p.repository", { id: "?2", account: "?1" })}
       GROUP BY lower(p.repository), p.issue ORDER BY p.issue`,
    )
      .bind(account, who.view)
      .all<Proposal>(),
  ]);
  return { repositories: repositories.results, proposals: proposals.results };
}

/** 控えに無い Issue は閉じている。控えが案より古ければ、控えの後に開いた Issue かもしれないので、閉じたと決めない */
function closedIn({ snapshot, read_at }: Repository): (proposal: Proposal) => boolean {
  const listed = parseSnapshot(snapshot)?.issues;
  if (listed === undefined || read_at === null) return () => false;
  const open = new Set(listed.map(({ issue }) => issue));
  return ({ issue, updated_at }) => updated_at < read_at && !open.has(issue);
}

export const listPolicyProposals = (
  env: PortsEnv,
  who: Session,
  account: string,
): Promise<ApiAnswer> =>
  whenReady(async () => {
    const [found, manages] = await readManaged(env, who, account, readProposals);
    const repositories = found.repositories.map((row) => {
      const closed = closedIn(row);
      const proposals = found.proposals
        .filter((p) => p.repository === row.repository.toLowerCase() && !closed(p))
        .map(({ issue, comment_id, text, author, updated_at }) => ({
          issue,
          comment_id,
          text,
          author,
          updated_at,
        }));
      return { repository: row.repository, admin: manages(row.repository), proposals };
    });
    return { status: 200, body: { repositories } };
  });
