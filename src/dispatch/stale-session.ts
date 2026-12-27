import { isShadow } from "../director/contract.ts";
import { LABELS } from "../flow/core/labels.ts";
import type { GithubClient } from "../github/client.ts";
import { pageRows } from "../github/core/schema.ts";
import {
  hasLivePull,
  isStaleSession,
  staleSessionComment,
  type StaleSessionRequest,
} from "../github/core/stale-session.ts";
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
};

const PER_PAGE = 100;

/** 読み切れない Issue は、残りに開いた PR があるかもしれないので外さない */
const MAX_TIMELINE_PAGES = 5;

type Context = { env: Env; director: LabelDirector; d: Deps };

/**
 * 止まった会話の `state:working` を外す頼みの受け手（積むのは毎時の突き合わせ）。積んでから受けるまでに会話が動き出しうるので、
 * Issue を引き直して確かめる。AI の回が持っている Issue のラベルは、オーケストレーターが付け外しするので触らない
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
  const call: Call = { client, at: { ...repo, issue_number: issue }, d, attempts };
  return (await keep(call)) ?? removeLabel(call);
}

/** 会話が続いているか、読めなければ、そのときの結果。外してよければ null */
async function keep({ client, at, d, attempts }: Call): Promise<Outcome | null> {
  const found = await githubCall(
    d,
    () => client.request("GET /repos/{owner}/{repo}/issues/{issue_number}", at),
    attempts,
  );
  if (found.verdict.kind !== "ok") return { verdict: found.verdict, reason: "read-failed" };
  return isStaleSession(found.body, d.now())
    ? keepForPull({ client, at, d, attempts })
    : skipped("moved");
}

async function keepForPull({ client, at, d, attempts }: Call): Promise<Outcome | null> {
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
    const rows = pageRows(body);
    if (hasLivePull(rows, d.now())) return skipped("live-pull");
    if (rows.length < PER_PAGE) return null;
  }
  return skipped("long-timeline");
}

async function removeLabel({ client, at, d, attempts }: Call): Promise<Outcome> {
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
  if (removed.verdict.kind !== "ok") return { verdict: removed.verdict, reason: "remove-failed" };
  // 書けなくても受け直さない（ラベルはもう外れている）。先に書くと updated_at が進み、受け直したときに外せなくなる
  const comment = await githubCall(
    d,
    () =>
      client.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
        ...at,
        body: staleSessionComment(),
      }),
    attempts,
  );
  if (comment.verdict.kind !== "ok")
    console.error("印を外した理由のコメントを書けませんでした", at.issue_number, comment.status);
  return skipped("released");
}
