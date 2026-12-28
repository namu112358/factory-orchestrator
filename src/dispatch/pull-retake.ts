/**
 * Claude のセッションが人の名義で開いた PR を閉じ、同じブランチから App の名義で作り直す。セッションの環境に `POST /pull` の値が
 * 無いと、作る側では bot の名義にできないため（作者は後から変えられず、同じブランチと向き先の PR は 2 つ開けないので、先に閉じる）
 */
import {
  closedByBot,
  hasHumanComment,
  isFresh,
  type PullRetakeRequest,
  type Retake,
  retakenComment,
  retakeOf,
} from "../github/core/pull-retake.ts";
import { pageRows } from "../github/core/schema.ts";
import { fetchWriter } from "../github/writer.ts";
import { namingOf } from "../repository/naming.ts";
import type { GithubVerdict } from "./core/dispatch.ts";
import { prCreator } from "./core/open-pull.ts";
import type { Deps } from "./deps.ts";
import { CALL_TIMEOUT_MS, githubCall } from "./github-call.ts";
import { settleLiveWrite, writeTarget } from "./issue-write.ts";
import { openPull, type OpenPullEnv } from "./open-pull.ts";

/** 作ってから 2 分のうちに、もう一度聞ける間 */
const RETRY_SECONDS = 30;

type Outcome = { verdict: GithubVerdict; reason: string };
type Target = NonNullable<Awaited<ReturnType<typeof writeTarget>>>;
type Call = {
  send: (
    call: (client: Target["client"]) => ReturnType<Target["client"]["request"]>,
  ) => ReturnType<typeof githubCall>;
  repo: Target["repo"];
  pr: number;
};

const settled = (reason: string): Outcome => ({ verdict: { kind: "ok" }, reason });

export async function handlePullRetake(
  message: Message<unknown>,
  { pr }: PullRetakeRequest,
  given: Env,
  d: Deps,
): Promise<void> {
  const env: Env & OpenPullEnv = given;
  const what = { name: "PR を bot の名義で作り直す", about: { pr } };
  await settleLiveWrite(message, env, what, async () => {
    if (prCreator(env) !== "app") return settled("no-app");
    const target = await writeTarget(env, d, "pull");
    if (target === null) return { verdict: { kind: "fatal" }, reason: "not-configured" };
    const { client, repo } = target;
    const send: Call["send"] = (go) => githubCall(d, () => go(client), message.attempts);
    return await retake(env, d, { send, repo, pr }, message.attempts);
  });
}

async function retake(
  env: Env & OpenPullEnv,
  d: Deps,
  call: Call,
  attempts: number,
): Promise<Outcome> {
  const found = await call.send((c) =>
    c.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
      ...call.repo,
      pull_number: call.pr,
    }),
  );
  if (found.verdict.kind !== "ok") return { verdict: found.verdict, reason: "read-failed" };
  const pull = retakeOf(found.body, namingOf(env));
  if (pull === null) return settled("not-needed");
  const stopped = pull.open
    ? ((await refusal(env, d, pull.author, isFresh(found.body, d.now()))) ?? (await close(call)))
    : await resumable(call, attempts);
  return stopped ?? (await remake(env, d, call, pull));
}

const patchState = ({ send, repo, pr }: Call, state: "open" | "closed") =>
  send((c) =>
    c.request("PATCH /repos/{owner}/{repo}/pulls/{pull_number}", {
      ...repo,
      pull_number: pr,
      state,
    }),
  );

/** レビューか、人のコメント（列に入れる頼みも）があれば、その結果。まだだれも進めていなければ null */
async function underway({ send, repo, pr }: Call): Promise<Outcome | null> {
  const reviews = await send((c) =>
    c.request("GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews", {
      ...repo,
      pull_number: pr,
    }),
  );
  if (reviews.verdict.kind !== "ok") return { verdict: reviews.verdict, reason: "read-failed" };
  const comments = await send((c) =>
    c.request("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", {
      ...repo,
      issue_number: pr,
    }),
  );
  if (comments.verdict.kind !== "ok") return { verdict: comments.verdict, reason: "read-failed" };
  const started = pageRows(reviews.body).length > 0 || hasHumanComment(comments.body);
  return started ? settled("underway") : null;
}

/**
 * 作り直してはいけない PR なら、その結果。公開のリポジトリでは、書き込みの権限が無い人も、今あるブランチから PR を開ける。
 * 権限を聞けなければ、閉じずに受け直す
 */
async function refusal(env: Env, d: Deps, author: string, fresh: boolean): Promise<Outcome | null> {
  if (!fresh) return settled("too-old");
  const writer = await fetchWriter(env, author, d.fetch as typeof fetch, {
    timeoutMs: CALL_TIMEOUT_MS,
  });
  if (writer === null)
    return { verdict: { kind: "retry", delaySeconds: RETRY_SECONDS }, reason: "read-failed" };
  return writer ? null : settled("no-permission");
}

/** 閉じたら null */
async function close(call: Call): Promise<Outcome | null> {
  const moving = await underway(call);
  if (moving !== null) return moving;
  const closed = await patchState(call, "closed");
  return closed.verdict.kind === "ok" ? null : { verdict: closed.verdict, reason: "close-failed" };
}

/** 前の受け取りが、閉じた後に止まっていれば null（続きから作る） */
async function resumable(call: Call, attempts: number): Promise<Outcome | null> {
  if (attempts <= 1) return settled("closed");
  const issue = await call.send((c) =>
    c.request("GET /repos/{owner}/{repo}/issues/{issue_number}", {
      ...call.repo,
      issue_number: call.pr,
    }),
  );
  if (issue.verdict.kind !== "ok") return { verdict: issue.verdict, reason: "read-failed" };
  return closedByBot(issue.body) ? null : settled("closed");
}

/** 作れなければ、PR の無い状態で残さないように、元の PR を開き直す。開き直せなければ、受け直して続きから作る */
async function remake(
  env: Env & OpenPullEnv,
  d: Deps,
  call: Call,
  { pull, base, author }: Retake,
): Promise<Outcome> {
  const make = () => openPull(env, d, pull, { base, assignee: author });
  const first = await make();
  const made = first.ok ? first : await make();
  if (made.ok) return await tell(call, made.number);
  console.error("PR を bot の名義で作り直せませんでした", { pr: call.pr, reason: made.reason });
  const reopened = await patchState(call, "open");
  return { verdict: reopened.verdict, reason: "reopened" };
}

async function tell({ send, repo, pr }: Call, to: number): Promise<Outcome> {
  const told = await send((c) =>
    c.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
      ...repo,
      issue_number: pr,
      body: retakenComment(to),
    }),
  );
  // 受け直すと、コメントが 2 つになりうる
  if (told.verdict.kind !== "ok")
    console.error("作り直した PR の番号を書けませんでした", { pr, to });
  return settled("retaken");
}
