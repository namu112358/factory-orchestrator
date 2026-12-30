import { LABELS } from "../flow/core/labels.ts";
import { login } from "../flow/core/person.ts";
import { pageRows } from "../github/core/schema.ts";
import {
  assigneeCandidates,
  keepersOf,
  lastMarker,
  needsAssignee,
  noAssigneeComment,
  type Unassigned,
  unassignedWait,
  type WorkingAssigneeRequest,
} from "../github/core/working-assignee.ts";
import { directorOf } from "../repository/scope.ts";
import { type Call as Send, placeAssignee, type Turn, watchedCall } from "./assign.ts";
import { DEFAULT_RETRY_AFTER_SECONDS, type GithubVerdict } from "./core/dispatch.ts";
import type { Deps } from "./deps.ts";
import { githubCall } from "./github-call.ts";
import { settleLiveWrite, writeTarget } from "./issue-write.ts";
import { SplitStore } from "./split-store.ts";

type Outcome = { verdict: GithubVerdict; reason: string };

/** elsewhere: ほかの Issue を読む呼び出し（send は、答えの担当者を、この Issue のものとして控える） */
type Call = {
  send: Send;
  elsewhere: Send;
  at: { owner: string; repo: string; issue_number: number };
  attempts: number;
};

const PER_PAGE = 100;

/** これより多ければ、読めた分だけで決める */
const MAX_EVENT_PAGES = 10;

/** 分割でできた子なのに、元の Issue がまだ分からないとき、頼みを後に回す回数 */
const ORIGIN_WAITS = 2;

const settled = (reason: string): Outcome => ({ verdict: { kind: "ok" }, reason });

/**
 * 開いているのに担当者が空の Issue に、担当者を入れる頼みの受け手（積むのは受け口と毎時の突き合わせ）。積んでから受けるまでに
 * 人が担当者を入れうるので、Issue を引き直して確かめる。だれも入れられなければ、人の番に移す
 */
export async function handleWorkingAssignee(
  message: Message<unknown>,
  request: WorkingAssigneeRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  const { issue } = request;
  const turn: Turn = { attempts: message.attempts, live: null };
  // 何も読めなければ、空のままとみなす（頼みは、担当者が空の Issue だけに積む）
  const ended = () =>
    directorOf(env).assignSettled(issue, {
      login: null,
      live: turn.live ?? { assignees: [], at: d.now() },
    });
  await settleLiveWrite(
    message,
    env,
    { name: "担当者が空の Issue に担当者を入れる", about: { issue }, ended },
    () => fill(env, request, turn, d),
  );
}

async function fill(
  env: Env,
  request: WorkingAssigneeRequest,
  turn: Turn,
  d: Deps,
): Promise<Outcome> {
  const target = await writeTarget(env, d, "issue");
  if (target === null) return { verdict: { kind: "fatal" }, reason: "not-configured" };
  const { client, repo } = target;
  const call: Call = {
    send: watchedCall(d, client, turn),
    elsewhere: (send) => githubCall(d, () => send(client), turn.attempts),
    at: { ...repo, issue_number: request.issue },
    attempts: turn.attempts,
  };
  const found = await call.send((c) =>
    c.request("GET /repos/{owner}/{repo}/issues/{issue_number}", call.at),
  );
  if (found.verdict.kind !== "ok") return { verdict: found.verdict, reason: "read-failed" };
  const needed = needsAssignee(found.body);
  return needed === null ? settled("not-needed") : assign(env, call, needed, d.now());
}

async function assign(env: Env, call: Call, issue: Unassigned, now: number): Promise<Outcome> {
  // Issue を引いた後に読む（引く前だと、その間に外された担当者を見落とす）
  const events = await readEvents(call);
  if (!Array.isArray(events)) return events;
  const wait = unassignedWait(events, now);
  if (wait > 0) {
    const delaySeconds = Math.ceil(wait / 1000);
    return { verdict: { kind: "retry", delaySeconds }, reason: "just-unassigned" };
  }
  const [allowed, asked] = await Promise.all([
    allowedBy(env, call, events),
    issue.author === null ? askedBy(env, call, issue) : [],
  ]);
  if (!Array.isArray(asked)) return asked;
  const people = assigneeCandidates([...allowed, issue.author, ...asked]);
  return (await assignFirst(env, call, people)) ?? handToHuman(call, issue);
}

/** だれも担当者にできなければ null。リポジトリの持ち主は、指示していない仕事を集めないように、代わりに入れない */
async function assignFirst(
  env: Env,
  call: Call,
  people: readonly string[],
): Promise<Outcome | null> {
  for (const name of people) {
    const stopped = await placeAssignee(env, call.send, call.at, name);
    if (stopped === null) return settled("assigned");
    if (stopped.reason !== "not-assignable")
      return { verdict: stopped.verdict, reason: "write-failed" };
  }
  return null;
}

/**
 * 実装に回してよいと判断した人。AI の回が持つ Issue では、出来事のラベルを付けた人を見ない（App のトークンを作れない間は人の
 * アカウントで書くので、オーケストレーターが付けたラベルが、その人の付けたものに見える）。札を付けた人が分からなければ、動いている
 * 回とずれないように、その回の持ち主を先にする
 */
async function allowedBy(
  env: Env,
  { at }: Call,
  events: readonly unknown[],
): Promise<(string | null)[]> {
  const director = directorOf(env);
  const [held, { marker, runOwner }] = await Promise.all([
    director.heldByAi(at.issue_number),
    director.issueOwners(at.issue_number),
  ]);
  return held ? [marker, runOwner] : [lastMarker(events)];
}

/**
 * bot が作った Issue の作成を指示した人。分割でできた子なら、分割を認めた人、元の Issue を受け持つ人の順（自動で分けたなら、認めた
 * 人はいない）。ほかの bot の Issue からは分からないので、空
 */
async function askedBy(
  env: Env,
  { elsewhere, at, attempts }: Call,
  { splitChild }: Unassigned,
): Promise<(string | null)[] | Outcome> {
  const origin = await new SplitStore(env, at.issue_number).origin();
  if (origin === null) {
    // 分割の受け手は、子を作った後に台帳に書くので、間に合わないことがある
    if (!splitChild || attempts > ORIGIN_WAITS) return [];
    const delaySeconds = DEFAULT_RETRY_AFTER_SECONDS;
    return { verdict: { kind: "retry", delaySeconds }, reason: "origin-unknown" };
  }
  const { verdict, body } = await elsewhere((c) =>
    c.request("GET /repos/{owner}/{repo}/issues/{issue_number}", {
      ...at,
      issue_number: origin.issue,
    }),
  );
  if (verdict.kind !== "ok") return { verdict, reason: "read-failed" };
  return [login(origin.approved_by), ...keepersOf(body)];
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
 * 作業中を外すのは、人の番の印を付けた後（間に、AI の回がこの Issue を拾わないように）。もう人の番なら何も書かない（毎時の
 * 突き合わせのたびに、同じコメントを重ねないため）
 */
async function handToHuman(call: Call, { working, human }: Unassigned): Promise<Outcome> {
  if (human && !working) return settled("already-human");
  const stopped = await askHuman(call, noAssigneeComment(working));
  if (stopped !== null) return stopped;
  return working ? endWork(call) : settled("no-one");
}

/** 書けたら null */
async function askHuman({ send, at }: Call, body: string): Promise<Outcome | null> {
  const comment = await send((c) =>
    c.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", { ...at, body }),
  );
  if (comment.verdict.kind !== "ok") return { verdict: comment.verdict, reason: "comment-failed" };
  const marked = await send((c) =>
    c.request("POST /repos/{owner}/{repo}/issues/{issue_number}/labels", {
      ...at,
      labels: [LABELS.human],
    }),
  );
  return marked.verdict.kind === "ok" ? null : { verdict: marked.verdict, reason: "label-failed" };
}

async function endWork({ send, at }: Call): Promise<Outcome> {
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
