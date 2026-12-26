import { isShadow } from "../director/contract.ts";
import {
  droppedChildren,
  parentAskComment,
  parentCloseComment,
  type ParentIssueRequest,
  parentReopenComment,
  type ParentReopenRequest,
  parentVerdict,
  reopenCheck,
  reopenCommentsSince,
  reopenVerdict,
} from "../github/core/parent-issue.ts";
import { DEFAULT_RETRY_AFTER_SECONDS, type GithubVerdict, writeResult } from "./core/dispatch.ts";
import type { Deps } from "./deps.ts";
import { githubCall, writeClient, writeTokenFor } from "./github-call.ts";
import { SplitStore } from "./split-store.ts";
import { REPOSITORY } from "./write.ts";

type Outcome = { verdict: GithubVerdict; detail: "written" | "unchanged"; reason: string };

type Call = { env: Env; github: ReturnType<typeof writeClient>; attempts: number; d: Deps };

type Context = { env: Env; d: Deps };

/** 書く親と、書く中身（state が null なら、コメントだけ）。書かないなら、そのときの結果 */
type Plan = { parent: number; body: string; state: "open" | "closed" | null } | Outcome;

type Step<R> = {
  /** ログの見出し */
  name: string;
  plan: (call: Call, request: R) => Promise<Plan>;
};

const CLOSE: Step<ParentIssueRequest> = { name: "親の Issue を閉じる", plan: planClose };

const REOPEN: Step<ParentReopenRequest> = { name: "親の Issue を開け直す", plan: planReopen };

/**
 * 子の Issue が閉じたときに、子がすべて閉じた親を閉じる頼みの受け手（積むのは受け口。src/ingest/ingest.ts）。
 * 親は `GET /issues/{子}/parent` で読み（子の数・本文・ラベル・状態が入る）、分割で作った子があれば、見送りで閉じたものが無いかを子の
 * 一覧で確かめる（あれば閉じずにコメントで聞く。同じ頼みが 2 回届くと、聞くコメントは 2 つになりうる）。影のときは書かずに、
 * 書くはずだった中身をログに残して捨てる。親が閉じていれば書かないので、同じ頼みを 2 回受けても結果は同じ。
 * 上限と 5xx は遅らせて受け直し、ほかの失敗はあきらめる。結果はログに残す
 * （D1 の github_writes の kind は CHECK で label・ready に限られる）
 */
export function handleParentIssue(
  message: Message<unknown>,
  request: ParentIssueRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  return handle(CLOSE, message, request, { env, d });
}

/**
 * 閉じた親に開いた子ができたときに、自動で閉じた親を開け直す頼みの受け手（積むのは受け口と毎時の突き合わせ）。
 * 親を `GET /issues/{子}/parent` で読み、ほかの条件に当たるときだけ、自動で閉じたかを親のコメントで確かめる。
 * 親が開いていれば書かないので、同じ頼みを 2 回受けても結果は同じ。影・失敗・ログの扱いは閉じる頼みと同じ
 */
export function handleParentReopen(
  message: Message<unknown>,
  request: ParentReopenRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  return handle(REOPEN, message, request, { env, d });
}

async function handle<R extends { child: number }>(
  step: Step<R>,
  message: Message<unknown>,
  request: R,
  context: Context,
): Promise<void> {
  let outcome: Outcome;
  try {
    outcome = await run(step, context, request, message.attempts);
  } catch (error) {
    console.error("親の Issue を確かめられませんでした", error);
    outcome = {
      verdict: { kind: "retry", delaySeconds: DEFAULT_RETRY_AFTER_SECONDS },
      detail: "written",
      reason: "error",
    };
  }
  const result = writeResult(outcome.verdict, outcome.detail, message.attempts);
  console.log(`${step.name}頼み`, {
    child: request.child,
    reason: outcome.reason,
    result,
    attempts: message.attempts,
  });
  if (result === "retry" && outcome.verdict.kind === "retry") {
    message.retry({ delaySeconds: outcome.verdict.delaySeconds });
    return;
  }
  if (result === "gave-up") console.error(`${step.name}のをあきらめました`, message.id);
  message.ack();
}

async function run<R>(
  step: Step<R>,
  { env, d }: Context,
  request: R,
  attempts: number,
): Promise<Outcome> {
  const token = await writeTokenFor(env, d, "issue");
  if (!token || !REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")) {
    console.error("GitHub の書き込みのトークンかリポジトリの名前が置かれていません");
    return { verdict: { kind: "fatal" }, detail: "written", reason: "not-configured" };
  }
  const call: Call = { env, github: writeClient(env, token, d), attempts, d };
  const plan = await step.plan(call, request);
  if (!("parent" in plan)) return plan;
  if (isShadow(env.DIRECTOR_MODE)) {
    console.warn(`影なので、${step.name}のを書かずに捨てます`, plan);
    return { verdict: { kind: "ok" }, detail: "unchanged", reason: "shadow" };
  }
  return writeParent(call, plan);
}

const unchanged = (reason: string): Outcome => ({
  verdict: { kind: "ok" },
  detail: "unchanged",
  reason,
});

/** 親の答え。親が無い・読めないなら、そのときの結果 */
async function readParent(
  { github: { client, repo }, attempts, d }: Call,
  child: number,
): Promise<{ body: unknown } | Outcome> {
  const parent = await githubCall(
    d,
    () =>
      client.request("GET /repos/{owner}/{repo}/issues/{issue_number}/parent", {
        ...repo,
        issue_number: child,
      }),
    attempts,
  );
  if (parent.status === 404) return unchanged("no-parent");
  if (parent.verdict.kind !== "ok")
    return { verdict: parent.verdict, detail: "written", reason: "read-failed" };
  return { body: parent.body };
}

async function planClose(call: Call, request: ParentIssueRequest): Promise<Plan> {
  const found = await readParent(call, request.child);
  if (!("body" in found)) return found;
  const verdict = parentVerdict(found.body);
  if (!verdict.close) return unchanged(verdict.reason);
  return (
    (await planAsk(call, verdict.parent)) ?? {
      parent: verdict.parent,
      body: parentCloseComment(request.child),
      state: "closed",
    }
  );
}

/** 分割で作った子に見送りで閉じたものがあれば、閉じずに聞く。無ければ null（閉じてよい） */
async function planAsk(call: Call, parent: number): Promise<Plan | null> {
  const split = await new SplitStore(call.env, parent).childrenUnder();
  if (split.size === 0) return null;
  const { client, repo } = call.github;
  const children = await githubCall(
    call.d,
    () =>
      client.request("GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues", {
        ...repo,
        issue_number: parent,
        per_page: 100,
      }),
    call.attempts,
  );
  if (children.verdict.kind !== "ok")
    return { verdict: children.verdict, detail: "written", reason: "read-failed" };
  const dropped = droppedChildren(children.body).filter((n) => split.has(n));
  return dropped.length === 0 ? null : { parent, body: parentAskComment(dropped), state: null };
}

async function planReopen(call: Call, request: ParentReopenRequest): Promise<Plan> {
  const found = await readParent(call, request.child);
  if (!("body" in found)) return found;
  const comments = await readComments(call, reopenCheck(found.body));
  if (!("body" in comments)) return comments;
  const verdict = reopenVerdict(found.body, comments.body);
  return verdict.reopen
    ? { parent: verdict.parent, body: parentReopenComment(request.child), state: "open" }
    : unchanged(verdict.reason);
}

/**
 * 自動で閉じたかを確かめる親のコメント（閉じた時刻の少し前から）。ほかの条件に当たらない親では読まず、そのときの結果を返す
 */
async function readComments(
  { github: { client, repo }, attempts, d }: Call,
  check: ReturnType<typeof reopenCheck>,
): Promise<{ body: unknown } | Outcome> {
  if (!check.ok) return unchanged(check.reason);
  const since = reopenCommentsSince(check.closedAt);
  if (since === null) return unchanged("closed-by-hand");
  const comments = await githubCall(
    d,
    () =>
      client.request("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", {
        ...repo,
        issue_number: check.parent,
        since,
        per_page: 100,
      }),
    attempts,
  );
  if (comments.verdict.kind !== "ok")
    return { verdict: comments.verdict, detail: "written", reason: "read-failed" };
  return { body: comments.body };
}

/** コメント → 状態の順に書く（理由を残してから閉じ・開ける） */
async function writeParent(
  { github: { client, repo }, attempts, d }: Call,
  { parent, body, state }: { parent: number; body: string; state: "open" | "closed" | null },
): Promise<Outcome> {
  const comment = await githubCall(
    d,
    () =>
      client.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
        ...repo,
        issue_number: parent,
        body,
      }),
    attempts,
  );
  if (comment.verdict.kind !== "ok")
    return { verdict: comment.verdict, detail: "written", reason: "comment-failed" };
  if (state === null) return { verdict: comment.verdict, detail: "written", reason: "asked" };
  const patch = await githubCall(
    d,
    () =>
      client.request("PATCH /repos/{owner}/{repo}/issues/{issue_number}", {
        ...repo,
        issue_number: parent,
        ...(state === "closed" ? { state, state_reason: "completed" as const } : { state }),
      }),
    attempts,
  );
  return {
    verdict: patch.verdict,
    detail: "written",
    reason: state === "closed" ? "closed" : "reopened",
  };
}
