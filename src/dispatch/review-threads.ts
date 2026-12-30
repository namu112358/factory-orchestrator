/**
 * 第三者役の判定が要るレビューのスレッドを見つけて D1 に残し、判定（thread-judge.ts）を頼む受け手（積むのは受け口と、判定し直すときの
 * 判定の受け手。選び方は core/review-threads.ts）。GitHub には書かない
 */
import { isPaused } from "../director/contract.ts";
import { readChecks } from "../github/core/observe.ts";
import type { ReviewThreadsRequest } from "../github/core/review-threads-request.ts";
import { namingOf } from "../repository/naming.ts";
import { judgesReviewThreads } from "../repository/repository.ts";
import { directorOf } from "../repository/scope.ts";
import { RETRY, Unanswered } from "./app-github.ts";
import { type GithubVerdict, writeResult } from "./core/dispatch.ts";
import {
  repliersOf,
  type ReviewThread,
  type ThreadTarget,
  threadTargets,
} from "./core/review-threads.ts";
import type { ThreadJudgeRequest } from "./core/thread-judge.ts";
import type { Deps } from "./deps.ts";
import { type GithubAsk, githubAsk } from "./github-ask.ts";
import { canWrite, readThreads } from "./review-threads-read.ts";
import { noteBatchAsked, noteThreadTargets, takeBatch } from "./review-threads-store.ts";

/** GitHub に書かないので、影でも記録して判定する。止め札と、入れていないリポジトリでは、GitHub も読まない */
export async function handleReviewThreads(
  message: Message<unknown>,
  { pr }: ReviewThreadsRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  if (isPaused(env.DIRECTOR_MODE) || !judgesReviewThreads(env)) {
    message.ack();
    return;
  }
  const { verdict, found } = await attempt(env, pr, message.attempts, d);
  const result = writeResult(verdict, found > 0 ? "written" : "unchanged", message.attempts);
  console.log("判定の要るスレッドの確かめ", { pr, result, found, attempts: message.attempts });
  if (result === "gave-up") console.error("判定の要るスレッドを探すのをあきらめました", pr);
  settle(message, verdict, result);
}

function settle(
  message: Message<unknown>,
  verdict: GithubVerdict,
  result: ReturnType<typeof writeResult>,
): void {
  if (result === "retry" && verdict.kind === "retry") {
    message.retry({ delaySeconds: verdict.delaySeconds });
    return;
  }
  message.ack();
}

type Outcome = { verdict: GithubVerdict; found: number };

async function attempt(env: Env, pr: number, attempts: number, d: Deps): Promise<Outcome> {
  try {
    const found = await findTargets(env, pr, await githubAsk(env, d, attempts), d);
    return { verdict: { kind: "ok" }, found };
  } catch (error) {
    console.error("判定の要るスレッドを確かめられませんでした", pr, error);
    return { verdict: error instanceof Unanswered ? error.verdict : RETRY, found: 0 };
  }
}

async function findTargets(env: Env, pr: number, ask: GithubAsk, d: Deps): Promise<number> {
  const pull = await readThreads(env, pr, ask);
  if (pull.unreadable > 0)
    console.warn("最後まで読めないスレッドは、判定の対象にしません", pr, pull.unreadable);
  if (!pull.judged || pull.threads.length === 0) return 0;
  const writers = await writersOf(env, pull.threads);
  const passed = await gatesPassed(env, pull.headSha, ask);
  const now = d.now();
  const targets = threadTargets(pull, { writers, passed, now });
  const found = await noteThreadTargets(env, { pr, sha: pull.headSha, now }, targets);
  await askJudge(env, { pr, sha: pull.headSha, now }, targets);
  return found;
}

/** 1 つの PR の対象をまとめて、判定を 1 つ頼む。積めなかった対象は、次のきっかけでまた頼む */
async function askJudge(
  env: Env,
  { pr, sha, now }: { pr: number; sha: string; now: number },
  targets: readonly ThreadTarget[],
): Promise<void> {
  const batch = crypto.randomUUID();
  if ((await takeBatch(env, { sha, now, batch }, targets)) === 0) return;
  const request: ThreadJudgeRequest = { kind: "thread-judge", pr, batch };
  try {
    await env.ISSUE_LABEL_QUEUE.send(request);
  } catch (error) {
    console.error("スレッドの判定を積めませんでした", pr, error);
    return;
  }
  await noteBatchAsked(env, batch, now);
}

async function writersOf(env: Env, threads: readonly ReviewThread[]): Promise<Set<string>> {
  const writers = new Set<string>();
  for (const login of repliersOf(threads)) {
    if (await canWrite(env, login)) writers.add(login);
  }
  return writers;
}

const PAGE = 100;

/** 頭の commit で、CI・レビューの合否と、このリポジトリに付くはずの門のチェックが、全部通ったか */
async function gatesPassed(env: Env, sha: string, ask: GithubAsk): Promise<boolean> {
  const director = directorOf(env);
  const known = await director.knownGates();
  const body = await ask("GET /repos/{owner}/{repo}/commits/{ref}/check-runs", {
    ref: sha,
    per_page: PAGE,
  });
  const { ci, review, gateMissing } = readChecks(body, namingOf(env), known);
  return ci.state === "success" && review.state === "success" && gateMissing.length === 0;
}
