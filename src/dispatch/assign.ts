import { isShadow } from "../director/contract.ts";
import { loginKey } from "../flow/core/person.ts";
import { directorOf } from "../repository/scope.ts";
import { type AssignRequest, type AssignStep, assignStep } from "./core/assign.ts";
import { DEFAULT_RETRY_AFTER_SECONDS, type GithubVerdict, writeResult } from "./core/dispatch.ts";
import { assigned } from "./core/pull-people.ts";
import type { Deps } from "./deps.ts";
import { githubCall, writeClient, writeTokenFor } from "./github-call.ts";
import { REPOSITORY } from "./write.ts";

type Outcome = {
  verdict: GithubVerdict;
  detail: "written" | "unchanged" | "stale";
  reason: "not-assignable" | null;
};

const settled = (detail: Outcome["detail"], reason: Outcome["reason"] = null): Outcome => ({
  verdict: { kind: "ok" },
  detail,
  reason,
});

const answered = (verdict: GithubVerdict): Outcome => ({
  verdict,
  detail: "written",
  reason: null,
});

/**
 * 実装の札を付けた人を、Issue の担当者にする頼みの受け手。影のときは書かずに捨てる。担当者にできない人なら、前の担当者を残して終える。
 * 結果はログに残す（D1 の github_writes の kind は CHECK で label・ready に限られる）
 */
export async function handleAssign(
  message: Message<unknown>,
  request: AssignRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  if (isShadow(env.DIRECTOR_MODE)) {
    console.warn("影なので、Issue の担当者を替えずに捨てます", request);
    message.ack();
    return;
  }
  let outcome: Outcome;
  try {
    outcome = await assign(env, request, message.attempts, d);
  } catch (error) {
    console.error("Issue の担当者を替えられませんでした", error);
    outcome = answered({ kind: "retry", delaySeconds: DEFAULT_RETRY_AFTER_SECONDS });
  }
  const { verdict, detail, reason } = outcome;
  const result = writeResult(verdict, detail, message.attempts);
  console.log("Issue の担当者を替える頼み", {
    ...request,
    result,
    reason,
    attempts: message.attempts,
  });
  if (result === "retry" && verdict.kind === "retry") {
    message.retry({ delaySeconds: verdict.delaySeconds });
    return;
  }
  if (result === "gave-up") console.error("Issue の担当者を替えるのをあきらめました", message.id);
  await tellSettled(env, request, outcome);
  message.ack();
}

/** 待たせている起動を進める。知らせられなくても、オーケストレーターは期限が来れば始める */
async function tellSettled(env: Env, { issue, login }: AssignRequest, o: Outcome): Promise<void> {
  const done = o.verdict.kind === "ok" && o.detail !== "stale" && o.reason === null;
  try {
    const director = directorOf(env);
    await director.assignSettled(issue, { login, assigned: done });
  } catch (error) {
    console.error("担当者を替え終えたことを、オーケストレーターに知らせられませんでした", error);
  }
}

/** 受け直しの間に別の人が札を付けていれば、古い頼みで上書きしない */
async function stepFor(env: Env, request: AssignRequest, issue: unknown): Promise<AssignStep> {
  const { marker, placed } = await directorOf(env).issueOwners(request.issue);
  const current = marker !== null && loginKey(marker) === loginKey(request.login);
  return current ? assignStep(request, issue, placed) : { kind: "stale" };
}

async function assign(
  env: Env,
  request: AssignRequest,
  attempts: number,
  d: Deps,
): Promise<Outcome> {
  const token = await writeTokenFor(env, d, "issue");
  if (!token || !REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")) {
    console.error("GitHub の書き込みのトークンかリポジトリの名前が置かれていません");
    return answered({ kind: "fatal" });
  }
  const { client, repo } = writeClient(env, token, d);
  const issue = { ...repo, issue_number: request.issue };
  const call: Call = (send) => githubCall(d, () => send(client), attempts);
  const found = await call((c) =>
    c.request("GET /repos/{owner}/{repo}/issues/{issue_number}", issue),
  );
  if (found.verdict.kind !== "ok") return answered(found.verdict);
  const step = await stepFor(env, request, found.body);
  if (step.kind !== "go") return settled(step.kind);
  // 付いたと確かめてから外す（担当者にできない人のときに、担当者のいない Issue にしない）
  const stopped = step.add ? await placeAssignee(env, call, issue, request.login) : null;
  return stopped ?? remove(call, issue, step.remove);
}

type Client = ReturnType<typeof writeClient>["client"];
type Call = (
  send: (client: Client) => ReturnType<Client["request"]>,
) => ReturnType<typeof githubCall>;
type Issue = { owner: string; repo: string; issue_number: number };

/**
 * Issue の担当者に入れ、人が入れたものと読まれないように控える。Webhook は書き込みの答えより先に届きうるので、書く前に控える。
 * 答えは addAssignee と同じ
 */
export async function placeAssignee(
  env: Env,
  call: Call,
  issue: Issue,
  login: string,
): Promise<Outcome | null> {
  const director = directorOf(env);
  await director.placeAssignee(issue.issue_number, login, true);
  const stopped = await addAssignee(call, issue, login);
  if (stopped !== null && stopped.verdict.kind !== "retry")
    await director.placeAssignee(issue.issue_number, login, false);
  return stopped;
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
