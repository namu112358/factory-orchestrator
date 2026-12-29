import { login } from "../flow/core/person.ts";
import { closingIssues } from "../github/core/linked.ts";
import {
  type PullAssigneeRequest,
  type Unassigned,
  unassignedPull,
} from "../github/core/pull-assignee.ts";
import { addAssignee } from "./assign.ts";
import type { GithubVerdict } from "./core/dispatch.ts";
import { firstAssignee, lastPusher } from "./core/pull-people.ts";
import type { Deps } from "./deps.ts";
import { githubCall } from "./github-call.ts";
import { settleLiveWrite, writeTarget } from "./issue-write.ts";
import { ISSUES, ROWS } from "./pull-person.ts";

type Outcome = { verdict: GithubVerdict; reason: string };
type Repo = { owner: string; repo: string };
type Send = Parameters<typeof addAssignee>[0];

const settled = (reason: string): Outcome => ({ verdict: { kind: "ok" }, reason });

/** 担当者が空の PR に担当者を入れる頼みの受け手。積んでから受けるまでに担当者が入りうるので、PR を引き直して確かめる */
export async function handlePullAssignee(
  message: Message<unknown>,
  { pr }: PullAssigneeRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  await settleLiveWrite(message, env, { name: "PR に担当者を入れる", about: { pr } }, async () => {
    const target = await writeTarget(env, d, "assignee");
    if (target === null) return { verdict: { kind: "fatal" }, reason: "not-configured" };
    const { client, repo } = target;
    const send: Send = (call) => githubCall(d, () => call(client), message.attempts);
    const found = await send((c) =>
      c.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", { ...repo, pull_number: pr }),
    );
    if (found.verdict.kind !== "ok") return { verdict: found.verdict, reason: "read-failed" };
    const pull = unassignedPull(found.body);
    return pull === null ? settled("not-needed") : await assignFirst(send, repo, pull);
  });
}

type Found = { name: string | null; verdict: GithubVerdict };
type Look = () => Promise<Found>;

const known = (name: string | null): Look => {
  const found: Found = { name, verdict: { kind: "ok" } };
  return () => Promise.resolve(found);
};

/** 試す順の人の引き方。前の人を入れられなかったときだけ、次を引く。作った人から持ち主まで並べ、空のまま残さない */
function looksFor(send: Send, repo: Repo, { author, head, body }: Unassigned): Look[] {
  const pusher: Look = async () => {
    const read = await send((c) =>
      c.request("GET /repos/{owner}/{repo}/activity", {
        ...repo,
        ref: `refs/heads/${head}`,
        per_page: ROWS,
      }),
    );
    return { name: lastPusher(read.body), verdict: read.verdict };
  };
  const issues = closingIssues(body, `${repo.owner}/${repo.repo}`).slice(0, ISSUES);
  const holders = issues.map((issue): Look => async () => {
    const read = await send((c) =>
      c.request("GET /repos/{owner}/{repo}/issues/{issue_number}", {
        ...repo,
        issue_number: issue,
      }),
    );
    return { name: firstAssignee(read.body), verdict: read.verdict };
  });
  return [known(author), ...(head === null ? [] : [pusher]), ...holders, known(login(repo.owner))];
}

/** 入れられたか、続けられなければ、その結果。次の人を試すなら null。引けないのが一時的なら受け直す（一度入れると、後から正しい人に替わらない） */
async function assign(send: Send, at: Repo & { issue_number: number }, look: Look) {
  const { name, verdict } = await look();
  if (verdict.kind === "retry") return { verdict, reason: "read-failed" };
  if (name === null) return null;
  const stopped = await addAssignee(send, at, name);
  if (stopped === null) return settled("assigned");
  return stopped.reason === "not-assignable"
    ? null
    : { verdict: stopped.verdict, reason: "write-failed" };
}

async function assignFirst(send: Send, repo: Repo, pull: Unassigned): Promise<Outcome> {
  for (const look of looksFor(send, repo, pull)) {
    const done = await assign(send, { ...repo, issue_number: pull.pr }, look);
    if (done !== null) return done;
  }
  console.error("PR の担当者にできる人が見つかりません", { pr: pull.pr });
  return settled("no-one");
}
