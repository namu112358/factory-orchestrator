import type { GithubEvent } from "./schema.ts";

/** 作成者・担当者でなくても、答えとして数える書き手（Issue の持ち主の側の人） */
const ANSWER_ASSOCIATIONS: ReadonlySet<string> = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

const same = (a: string | null, b: string | null): boolean =>
  a !== null && b !== null && a.toLowerCase() === b.toLowerCase();

/**
 * 答え待ちを解く、人の答えのコメントか。新しく書いた（created）Issue へのコメントで、書き手が作成者・担当者か持ち主の側の人
 * （author_association）で、Bot でなく、係の印が無いもの。答えで足りるかは次の回が決める（文は読まない）
 */
export function isAnswer(event: string, p: GithubEvent): boolean {
  if (event !== "issue_comment" || p.action !== "created") return false;
  if (p.issue.number === null || p.issue.pull_request !== null) return false;
  const c = p.comment;
  if (c.id === null || c.created_at === null || c.marked !== false) return false;
  if (c.user.type === "Bot") return false;
  const login = c.user.login;
  const association = c.author_association;
  return (
    same(login, p.issue.user.login) ||
    p.issue.assignees.some((a) => same(login, a?.login ?? null)) ||
    (association !== null && ANSWER_ASSOCIATIONS.has(association))
  );
}
