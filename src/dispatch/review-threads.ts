/**
 * 第三者役の判定が要るレビューのスレッドを見つけ、D1 に残す頼みの受け手（積むのは受け口。選び方は core/review-threads.ts）。
 * まだ AI には聞かず、GitHub にも書かない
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
  REVIEW_THREADS_QUERY,
  type ReviewThread,
  type ThreadsPage,
  threadsPageOf,
  threadTargets,
} from "./core/review-threads.ts";
import type { Deps } from "./deps.ts";
import { githubCall } from "./github-call.ts";
import { readerOf } from "./label-ask.ts";
import { noteThreadTargets } from "./review-threads-store.ts";

/** 書かないので、影でも記録する。止め札と、入れていないリポジトリでは、GitHub も読まない */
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
    const found = await findTargets(env, pr, await askerOf(env, attempts, d), d);
    return { verdict: { kind: "ok" }, found };
  } catch (error) {
    console.error("判定の要るスレッドを確かめられませんでした", pr, error);
    return { verdict: error instanceof Unanswered ? error.verdict : RETRY, found: 0 };
  }
}

/** 1 回呼んで本文を返す。2xx でなければ Unanswered を投げる */
type Ask = (route: string, params: object) => Promise<unknown>;

async function askerOf(env: Env, attempts: number, d: Deps): Promise<Ask> {
  const { client, repo } = await readerOf(env, d);
  return async (route, params) => {
    const call = () => client.request(route, { ...repo, ...params });
    const { verdict, body } = await githubCall(d, call, attempts);
    if (verdict.kind !== "ok") throw new Unanswered(verdict);
    return body;
  };
}

async function findTargets(env: Env, pr: number, ask: Ask, d: Deps): Promise<number> {
  const pull = await readThreads(env, pr, ask);
  if (pull.unreadable > 0)
    console.warn("最後まで読めないスレッドは、判定の対象にしません", pr, pull.unreadable);
  if (!pull.judged || pull.threads.length === 0) return 0;
  const writers = await writersOf(env, pull.threads);
  const passed = await gatesPassed(env, pull.headSha, ask);
  const now = d.now();
  const targets = threadTargets(pull, { writers, passed, now });
  return noteThreadTargets(env, { pr, sha: pull.headSha, now }, targets);
}

async function readPage(
  env: Env,
  pr: number,
  ask: Ask,
  after: string | null,
): Promise<ThreadsPage> {
  const [owner, name] = env.GITHUB_REPOSITORY.split("/");
  const variables = { owner, name, number: pr, after };
  const page = threadsPageOf(
    await ask("POST /graphql", { query: REVIEW_THREADS_QUERY, variables }),
  );
  if (page === null) throw new Unanswered(RETRY);
  return page;
}

/** 全部のページ。読んでいる間に頭の commit が替われば、違う版のスレッドを混ぜないよう、受け直す */
async function readThreads(env: Env, pr: number, ask: Ask): Promise<ThreadsPage> {
  let all = await readPage(env, pr, ask, null);
  while (all.judged && all.next !== null) {
    const page = await readPage(env, pr, ask, all.next);
    if (page.headSha !== all.headSha) throw new Unanswered(RETRY);
    all = {
      ...page,
      threads: [...all.threads, ...page.threads],
      unreadable: all.unreadable + page.unreadable,
    };
  }
  return all;
}

/** 聞けなければ受け直す（権限のある人の返信を、無いものとして扱わない） */
async function canWrite(env: Env, login: string): Promise<boolean> {
  const { writer } = await directorOf(env).isWriter(login);
  if (writer === null) throw new Unanswered(RETRY);
  return writer;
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
async function gatesPassed(env: Env, sha: string, ask: Ask): Promise<boolean> {
  const director = directorOf(env);
  const known = await director.knownGates();
  const body = await ask("GET /repos/{owner}/{repo}/commits/{ref}/check-runs", {
    ref: sha,
    per_page: PAGE,
  });
  const { ci, review, gateMissing } = readChecks(body, namingOf(env), known);
  return ci.state === "success" && review.state === "success" && gateMissing.length === 0;
}
