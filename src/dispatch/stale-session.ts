import { isShadow } from "../director/contract.ts";
import { LABELS } from "../flow/core/labels.ts";
import type { GithubClient } from "../github/client.ts";
import { pageRows } from "../github/core/schema.ts";
import { sessionNotice } from "../github/core/session-notice.ts";
import {
  judgeSession,
  mergedSessionComment,
  staleSessionComment,
  type SessionVerdict,
  type StaleSessionRequest,
  workingSession,
} from "../github/core/stale-session.ts";
import { appSelf } from "../github/read-token.ts";
import { repositoryOf } from "../repository/repository.ts";
import type { GithubVerdict } from "./core/dispatch.ts";
import type { Deps, LabelDirector } from "./deps.ts";
import { githubCall } from "./github-call.ts";
import { settleWrite, writeTarget } from "./issue-write.ts";

type Outcome = { verdict: GithubVerdict; reason: string };

type Call = {
  client: GithubClient;
  at: { owner: string; repo: string; issue_number: number };
  d: Deps;
  attempts: number;
  env: Env;
};

const PER_PAGE = 100;

/** 読み切れない Issue は、残りに新しい動きや開いた PR があるかもしれないので外さない */
const MAX_TIMELINE_PAGES = 5;

type Context = { env: Env; director: LabelDirector; d: Deps };

/**
 * 止まった会話の `state:working` を外す頼みの受け手（積むのは毎時の突き合わせ）。マージ済みの結ばれた PR があれば、人の番にする。
 * 積んでから受けるまでに会話が動き出しうるので、Issue を引き直して確かめる。AI の回が持っている Issue のラベルは、オーケストレーターが付け外しするので触らない
 */
export async function handleStaleSession(
  message: Message<unknown>,
  request: StaleSessionRequest,
  context: Context,
): Promise<void> {
  await settleWrite(message, { name: "止まった会話の印を外す", about: { ...request } }, () =>
    release(context, request.issue, message.attempts),
  );
}

const skipped = (reason: string): Outcome => ({ verdict: { kind: "ok" }, reason });

/** 触らない理由。触ってよければ null */
async function untouchedReason({ env, director }: Context, issue: number): Promise<string | null> {
  if (isShadow(env.DIRECTOR_MODE)) return "shadow";
  return (await director.heldByAi(issue)) ? "held-by-ai" : null;
}

async function release(context: Context, issue: number, attempts: number): Promise<Outcome> {
  const { env, d } = context;
  const untouched = await untouchedReason(context, issue);
  if (untouched !== null) return skipped(untouched);
  const target = await writeTarget(env, d, "session");
  if (target === null) return { verdict: { kind: "fatal" }, reason: "not-configured" };
  const { client, repo } = target;
  return settle({ client, at: { ...repo, issue_number: issue }, d, attempts, env });
}

async function settle(call: Call): Promise<Outcome> {
  const verdict = await judge(call);
  if ("verdict" in verdict) return verdict;
  if (verdict.kind === "keep") return skipped(verdict.reason);
  return verdict.kind === "release" ? letGo(call) : handToHuman(call, verdict);
}

/** 読めなければ、そのときの結果 */
async function judge(call: Call): Promise<SessionVerdict | Outcome> {
  const { client, at, d, attempts, env } = call;
  const found = await githubCall(
    d,
    () => client.request("GET /repos/{owner}/{repo}/issues/{issue_number}", at),
    attempts,
  );
  if (found.verdict.kind !== "ok") return { verdict: found.verdict, reason: "read-failed" };
  const session = workingSession(found.body);
  if (session === null) return skipped("moved");
  const timeline = await readTimeline(call);
  if (!Array.isArray(timeline)) return timeline;
  const own = await ownLogin(env, d);
  const facts = {
    issue: at.issue_number,
    repository: `${at.owner}/${at.repo}`,
    updatedAt: session.updatedAt,
    editedAt: await lastEdit(env, at.issue_number, own),
    own,
  };
  return judgeSession(timeline, facts, d.now());
}

/** 書き込みの名前。App が無い・読めなければ null（自分の書き込みも動きに数え、外さない側に倒れる） */
async function ownLogin(env: Env, d: Deps): Promise<string | null> {
  const slug = (await appSelf(env, d.fetch, { now: d.now() }))?.slug ?? null;
  return slug === null ? null : `${slug}[bot]`;
}

/** Issue の本文の書き直しは timeline に出ず、後の書き込みで更新の時刻からも分からなくなるので、受け口の記録から読む */
async function lastEdit(env: Env, issue: number, own: string | null): Promise<number | null> {
  const row = await env.DB.prepare(
    `SELECT MAX(received_at) AS at FROM github_events
     WHERE repository = ? AND issue = ? AND event = 'issues' AND action = 'edited'
       AND lower(COALESCE(sender, '')) <> ?`,
  )
    .bind(repositoryOf(env), issue, own?.toLowerCase() ?? "")
    .first<{ at: number | null }>();
  return row?.at ?? null;
}

async function readTimeline({ client, at, d, attempts }: Call): Promise<unknown[] | Outcome> {
  const events: unknown[] = [];
  for (let page = 1; page <= MAX_TIMELINE_PAGES; page++) {
    const { verdict, body } = await githubCall(
      d,
      () =>
        client.request("GET /repos/{owner}/{repo}/issues/{issue_number}/timeline", {
          ...at,
          per_page: PER_PAGE,
          page,
        }),
      attempts,
    );
    if (verdict.kind !== "ok") return { verdict, reason: "read-failed" };
    const found = pageRows(body);
    events.push(...found);
    if (found.length < PER_PAGE) return events;
  }
  return skipped("long-timeline");
}

async function letGo(call: Call): Promise<Outcome> {
  const removed = await removeLabel(call);
  if (removed.kind !== "ok") return { verdict: removed, reason: "remove-failed" };
  // 書けなくても受け直さない（ラベルはもう外れていて、受け直しても、印の無い Issue には書かない）
  const { verdict, status } = await comment(call, staleSessionComment());
  if (verdict.kind !== "ok")
    console.error("印を外した理由のコメントを書けませんでした", call.at.issue_number, status);
  return skipped("released");
}

/**
 * 作業中を外すのを最後にする。どちらの印も無い間に AI の回が拾わないようにするのと、途中で落ちても、受け直しが続きから書ける
 * ようにするため（理由のコメントは、出来事からもう書いたと分かる）
 */
async function handToHuman(
  call: Call,
  { pulls, told, markedAt }: Extract<SessionVerdict, { kind: "ask" }>,
): Promise<Outcome> {
  const { client, at, d, attempts } = call;
  if (!told) {
    const { verdict } = await comment(call, mergedSessionComment(pulls));
    if (verdict.kind !== "ok") return { verdict, reason: "comment-failed" };
  }
  const marked = await githubCall(
    d,
    () =>
      client.request("POST /repos/{owner}/{repo}/issues/{issue_number}/labels", {
        ...at,
        labels: [LABELS.human],
      }),
    attempts,
  );
  if (marked.verdict.kind !== "ok") return { verdict: marked.verdict, reason: "label-failed" };
  await notify(call, markedAt);
  const removed = await removeLabel(call);
  return { verdict: removed, reason: removed.kind === "ok" ? "asked" : "remove-failed" };
}

/**
 * 作業中を外す前に積む（外した後に落ちると、受け直しは印の無い Issue を見て終わり、知らせが出ない）。重なりは受け手が ID で捨てる。
 * 積めなくても、ラベルの書き込みは続ける
 */
async function notify({ env, at }: Call, markedAt: number | null): Promise<void> {
  try {
    await env.SLACK_QUEUE.send(sessionNotice(at.issue_number, markedAt));
  } catch (error) {
    console.error("人の番にした知らせを Slack のキューに渡せませんでした", at.issue_number, error);
  }
}

const comment = ({ client, at, d, attempts }: Call, body: string) =>
  githubCall(
    d,
    () =>
      client.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", { ...at, body }),
    attempts,
  );

async function removeLabel({ client, at, d, attempts }: Call): Promise<GithubVerdict> {
  const removed = await githubCall(
    d,
    () =>
      client.request("DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}", {
        ...at,
        name: LABELS.working,
      }),
    attempts,
    true,
  );
  return removed.verdict;
}
