import { LABELS } from "../../flow/core/labels.ts";
import type { GithubEvent } from "./schema.ts";

/** 作成者・担当者でなくても、答えとして数える書き手（Issue の持ち主の側の人） */
const ANSWER_ASSOCIATIONS: ReadonlySet<string> = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

const same = (a: string | null, b: string | null): boolean =>
  a !== null && b !== null && a.toLowerCase() === b.toLowerCase();

/** 答え待ちの印のある Issue か PR（権限を聞くのは、答えが要るものへのコメントだけ） */
const awaitingAnswer = (p: GithubEvent): boolean =>
  p.issue.labels.some((l) => l?.name === LABELS.answer);

/**
 * 新しく書いた（created）コメントで、Bot でなく、自動コメントの印が無いもの（書き手はまだ問わない）。PR へのコメントは、
 * 答え待ちの印のあるものだけ（問いを PR に書くのは、会話で進めた PR の直しだけ。attended.ts）
 */
function answerShaped(event: string, p: GithubEvent): boolean {
  if (event !== "issue_comment" || p.action !== "created") return false;
  if (p.issue.number === null || (p.issue.pull_request !== null && !awaitingAnswer(p)))
    return false;
  const c = p.comment;
  if (c.id === null || c.created_at === null || c.marked !== false) return false;
  return c.user.type !== "Bot";
}

/** 書き手が作成者・担当者か、author_association で持ち主の側の人に見える */
function byKnownAnswerer(p: GithubEvent): boolean {
  const login = p.comment.user.login;
  const association = p.comment.author_association;
  return (
    same(login, p.issue.user.login) ||
    p.issue.assignees.some((a) => same(login, a?.login ?? null)) ||
    (association !== null && ANSWER_ASSOCIATIONS.has(association))
  );
}

/**
 * 答え待ちを解く、人の答えのコメントか。新しく書いた（created）Issue へのコメントで、書き手が作成者・担当者か持ち主の側の人
 * （author_association）で、Bot でなく、自動コメントの印が無いもの。答えで足りるかは次の回が決める（文は読まない）。
 * writer: 書き手に書き込みの権限があると GitHub に聞いて確かめた（answererToAsk の人。籍を非公開にした内の人は
 * author_association が CONTRIBUTOR・NONE に見える）。答え待ちの印のある Issue へのコメントだけ、それで数える
 */
export function isAnswer(event: string, p: GithubEvent, writer = false): boolean {
  if (!answerShaped(event, p)) return false;
  return byKnownAnswerer(p) || (writer && awaitingAnswer(p));
}

/**
 * 書き込みの権限を GitHub に聞けば答えになりうるコメントの書き手（小文字）。答え待ちの印のある Issue へのコメントで、
 * 作成者・担当者でも持ち主の側の人にも見えないときだけ。ほかは null（聞かない）
 */
export function answererToAsk(event: string, p: GithubEvent): string | null {
  if (!answerShaped(event, p) || byKnownAnswerer(p) || !awaitingAnswer(p)) return null;
  const login = p.comment.user.login;
  return login === null || login === "" ? null : login.toLowerCase();
}
