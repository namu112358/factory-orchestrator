import { isShadow } from "../director/contract.ts";
import { LABELS } from "../flow/core/labels.ts";
import { login } from "../flow/core/person.ts";
import type { GithubClient } from "../github/client.ts";
import { pageRows } from "../github/core/schema.ts";
import {
  assigneeCandidates,
  lastWorker,
  needsAssignee,
  noAssigneeComment,
  type WorkingAssigneeRequest,
} from "../github/core/working-assignee.ts";
import { directorOf } from "../repository/scope.ts";
import { addAssignee } from "./assign.ts";
import type { GithubVerdict } from "./core/dispatch.ts";
import type { Deps } from "./deps.ts";
import { githubCall } from "./github-call.ts";
import { settleWrite, writeTarget } from "./issue-write.ts";

type Outcome = { verdict: GithubVerdict; reason: string };

type Call = {
  send: (
    request: (client: GithubClient) => ReturnType<GithubClient["request"]>,
    removing?: boolean,
  ) => ReturnType<typeof githubCall>;
  at: { owner: string; repo: string; issue_number: number };
};

const PER_PAGE = 100;

/** これより多ければ、読めた分だけで決める */
const MAX_EVENT_PAGES = 10;

const settled = (reason: string): Outcome => ({ verdict: { kind: "ok" }, reason });

/**
 * 作業中なのに担当者が空の Issue に、担当者を入れる頼みの受け手（積むのは受け口と毎時の突き合わせ）。積んでから受けるまでに
 * 人が担当者を入れうるので、Issue を引き直して確かめる。だれも入れられなければ、作業中のままにせず、人の番に移す
 */
export async function handleWorkingAssignee(
  message: Message<unknown>,
  request: WorkingAssigneeRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  if (isShadow(env.DIRECTOR_MODE)) {
    console.warn("影なので、作業中の Issue に担当者を入れずに捨てます", request);
    message.ack();
    return;
  }
  const about = { issue: request.issue };
  await settleWrite(message, { name: "作業中の Issue に担当者を入れる", about }, () =>
    fill(env, request, message.attempts, d),
  );
}

async function fill(
  env: Env,
  request: WorkingAssigneeRequest,
  attempts: number,
  d: Deps,
): Promise<Outcome> {
  const target = await writeTarget(env, d, "issue");
  if (target === null) return { verdict: { kind: "fatal" }, reason: "not-configured" };
  const { client, repo } = target;
  const call: Call = {
    send: (send, removing) => githubCall(d, () => send(client), attempts, removing),
    at: { ...repo, issue_number: request.issue },
  };
  const found = await call.send((c) =>
    c.request("GET /repos/{owner}/{repo}/issues/{issue_number}", call.at),
  );
  if (found.verdict.kind !== "ok") return { verdict: found.verdict, reason: "read-failed" };
  const needed = needsAssignee(found.body);
  return needed === null ? settled("not-needed") : assign(env, call, needed.author);
}

async function assign(env: Env, call: Call, author: string | null): Promise<Outcome> {
  const working = await workers(env, call);
  if (!Array.isArray(working)) return working;
  const people = assigneeCandidates([...working, author, login(call.at.owner)]);
  return (await assignFirst(call, people)) ?? handToHuman(call);
}

/** だれも担当者にできなければ null */
async function assignFirst(call: Call, people: readonly string[]): Promise<Outcome | null> {
  for (const name of people) {
    const stopped = await addAssignee(call.send, call.at, name);
    if (stopped === null) return settled("assigned");
    if (stopped.reason !== "not-assignable")
      return { verdict: stopped.verdict, reason: "write-failed" };
  }
  return null;
}

/**
 * 対応した人。AI の回が持つ Issue では、ラベルを付けた人を見ない（App のトークンを作れない間は人のアカウントで書くので、
 * オーケストレーターが付けたラベルが、その人の付けたものに見える）。回の途中で別の人が着手の札を付けていれば、その人を先にする
 * （着手の札の付け替え（assign.ts）は、知らない担当者がいると書かないので、別の人を先に入れると付け替えが消える）
 */
async function workers(env: Env, call: Call): Promise<(string | null)[] | Outcome> {
  const director = directorOf(env);
  const [held, { marker, runOwner }] = await Promise.all([
    director.heldByAi(call.at.issue_number),
    director.issueOwners(call.at.issue_number),
  ]);
  if (held) return [marker, runOwner];
  const events = await readEvents(call);
  return Array.isArray(events) ? [lastWorker(events), runOwner] : events;
}

async function readEvents({ send, at }: Call): Promise<unknown[] | Outcome> {
  const events: unknown[] = [];
  for (let page = 1; page <= MAX_EVENT_PAGES; page++) {
    const { verdict, body } = await send((c) =>
      c.request("GET /repos/{owner}/{repo}/issues/{issue_number}/events", {
        ...at,
        per_page: PER_PAGE,
        page,
      }),
    );
    if (verdict.kind !== "ok") return { verdict, reason: "read-failed" };
    const found = pageRows(body);
    events.push(...found);
    if (found.length < PER_PAGE) break;
  }
  return events;
}

/**
 * 理由のコメントを先に書く（後にすると、書けなかったときに、理由の分からない人の番が残る。ラベルを書けずに受け直すと 2 つになりうる）。
 * 作業中を外すのは、人の番の印を付けた後（間に、AI の回がこの Issue を拾わないように）
 */
async function handToHuman({ send, at }: Call): Promise<Outcome> {
  const comment = await send((c) =>
    c.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
      ...at,
      body: noAssigneeComment(),
    }),
  );
  if (comment.verdict.kind !== "ok") return { verdict: comment.verdict, reason: "comment-failed" };
  const marked = await send((c) =>
    c.request("POST /repos/{owner}/{repo}/issues/{issue_number}/labels", {
      ...at,
      labels: [LABELS.human],
    }),
  );
  if (marked.verdict.kind !== "ok") return { verdict: marked.verdict, reason: "label-failed" };
  const removed = await send(
    (c) =>
      c.request("DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}", {
        ...at,
        name: LABELS.working,
      }),
    true,
  );
  return { verdict: removed.verdict, reason: "no-one" };
}
