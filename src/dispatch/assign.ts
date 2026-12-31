import { loginKey } from "../flow/core/person.ts";
import type { GithubClient } from "../github/client.ts";
import { directorOf } from "../repository/scope.ts";
import {
  assigneesIn,
  type AssignRequest,
  type AssignStep,
  assignStep,
  type LiveAssignees,
  overdue,
} from "./core/assign.ts";
import type { GithubVerdict } from "./core/dispatch.ts";
import { assigned } from "./core/pull-people.ts";
import type { Deps } from "./deps.ts";
import { githubCall } from "./github-call.ts";
import { settleLiveWrite, writeTarget } from "./issue-write.ts";

type Detail = "written" | "unchanged" | "stale";
type Outcome = { verdict: GithubVerdict; detail: Detail; reason: Detail | "not-assignable" };

const settled = (detail: Detail, reason: Outcome["reason"] = detail): Outcome => ({
  verdict: { kind: "ok" },
  detail,
  reason,
});

const answered = (verdict: GithubVerdict): Outcome => ({
  verdict,
  detail: "written",
  reason: "written",
});

/** 1 回の受け取り。live: この回で最後に読めた担当者（書く途中で例外になっても残るように、外に置く） */
export type Turn = { attempts: number; live: LiveAssignees | null };

/**
 * 実装の札を付けた人を、Issue の担当者にする頼みの受け手。影のときは書かずに捨てる。担当者にできない人なら、前の担当者を残して終える。
 * 終えたら、待たせている起動を進める。最後まで知らせられなくても、オーケストレーターは期限が来れば始める
 */
export async function handleAssign(
  message: Message<unknown>,
  request: AssignRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  const { issue, login } = request;
  const turn: Turn = { attempts: message.attempts, live: null };
  const ended = () => directorOf(env).assignSettled(issue, { login, live: turn.live });
  await settleLiveWrite(
    message,
    env,
    { name: "Issue の担当者を替える", about: { issue, login }, ended },
    () => assign(env, request, turn, d),
  );
}

/**
 * 受け直しの間に別の人が札を付けていれば、古い頼みで上書きしない。遅れて届き、ほかの人の回がもう動いていれば、その持ち主と
 * 担当者をずらさないように捨てる（頼んだ人の回なら、途中まで書いた付け替えの続きなので、前の人を外し終える）
 */
async function stepFor(
  env: Env,
  request: AssignRequest,
  issue: unknown,
  now: number,
): Promise<AssignStep> {
  const { marker, placed, running, runOwner } = await directorOf(env).issueOwners(request.issue);
  const asked = (name: string | null) => loginKey(name ?? "") === loginKey(request.login);
  const othersRun = running && !asked(runOwner);
  if (othersRun && overdue(request, now)) return { kind: "stale" };
  const current = asked(marker);
  return current ? assignStep(request, issue, placed) : { kind: "stale" };
}

async function assign(env: Env, request: AssignRequest, turn: Turn, d: Deps): Promise<Outcome> {
  const target = await writeTarget(env, d, "issue");
  if (target === null) return answered({ kind: "fatal" });
  const issue = { ...target.repo, issue_number: request.issue };
  const call = watchedCall(d, target.client, turn);
  const found = await call((c) =>
    c.request("GET /repos/{owner}/{repo}/issues/{issue_number}", issue),
  );
  if (found.verdict.kind !== "ok") return answered(found.verdict);
  const step = await stepFor(env, request, found.body, d.now());
  if (step.kind !== "go") return settled(step.kind);
  // 付いたと確かめてから外す（担当者にできない人のときに、担当者のいない Issue にしない）
  const stopped = step.add ? await placeAssignee(env, call, issue, request.login) : null;
  return stopped ?? remove(call, issue, step.remove);
}

export type Call = (
  send: (client: GithubClient) => ReturnType<GithubClient["request"]>,
  removing?: boolean,
) => ReturnType<typeof githubCall>;
type Issue = { owner: string; repo: string; issue_number: number };

/** 答えに担当者があれば、turn に控える呼び出し */
export function watchedCall(d: Deps, client: GithubClient, turn: Turn): Call {
  return async (send, removing) => {
    const at = d.now();
    const answer = await githubCall(d, () => send(client), turn.attempts, removing);
    const assignees = assigneesIn(answer.body);
    if (assignees !== null) turn.live = { assignees, at };
    return answer;
  };
}

/**
 * Issue の担当者に入れ、人が入れたものと読まれないように控える。Webhook は書き込みの答えより先に届きうるので、書く前に控える。
 * 書けたかは答えを失うと分からないので、入らなかった人の控えは、頼みを終えるとき（assignSettled）に消す。答えは addAssignee と同じ
 */
export async function placeAssignee(
  env: Env,
  call: Call,
  issue: Issue,
  login: string,
): Promise<Outcome | null> {
  await directorOf(env).placeAssignee(issue.issue_number, login);
  return addAssignee(call, issue, login);
}

/** 付いたら null。付かなければ、そのときの結果 */
export async function addAssignee(
  call: Call,
  issue: Issue,
  login: string,
): Promise<Outcome | null> {
  const added = await call((c) =>
    c.request("POST /repos/{owner}/{repo}/issues/{issue_number}/assignees", {
      ...issue,
      assignees: [login],
    }),
  );
  const refused = added.status === 422;
  if (added.verdict.kind !== "ok" && !refused) return answered(added.verdict);
  return refused || !assigned(added.body, login) ? settled("unchanged", "not-assignable") : null;
}

async function remove(call: Call, issue: Issue, assignees: string[]): Promise<Outcome> {
  if (assignees.length === 0) return settled("written");
  const removed = await call((c) =>
    c.request("DELETE /repos/{owner}/{repo}/issues/{issue_number}/assignees", {
      ...issue,
      assignees,
    }),
  );
  return answered(removed.verdict);
}
