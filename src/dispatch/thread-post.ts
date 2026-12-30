/**
 * 第三者役の判定を、レビューのスレッドに App の名前で返信し、片付いていれば閉じる受け手（docs/design/worker.md の「判定をスレッドに書く」）。
 * 書けなかったことは D1 に残り、毎時の見張り（src/reconcile/thread-post-watch.ts）が知らせる
 */
import { isPaused, isShadow } from "../director/contract.ts";
import { UnmadeWriteToken } from "../github/read-token.ts";
import { judgesReviewThreads } from "../repository/repository.ts";
import { appGithub, RETRY, Unanswered } from "./app-github.ts";
import { type GithubVerdict, writeResult } from "./core/dispatch.ts";
import { postBody, postStep, type ThreadPostRequest, verdictToPost } from "./core/thread-post.ts";
import type { Deps } from "./deps.ts";
import { githubAsk } from "./github-ask.ts";
import { readThreads } from "./review-threads-read.ts";
import { closeThread } from "./thread-close.ts";
import { searchAgain } from "./thread-judge-run.ts";
import {
  claimPost,
  endPost,
  noteReplied,
  POST_LEASE_MS,
  postedBefore,
} from "./thread-post-store.ts";

type Run = { env: Env; d: Deps; request: ThreadPostRequest; attempts: number };

const REPLIES = "POST /repos/{owner}/{repo}/pulls/{pull_number}/comments/{comment_id}/replies";

async function reply({ env, d, request, attempts }: Run, body: string): Promise<void> {
  const { ask } = await appGithub(env, attempts, d, "pull");
  const at = { pull_number: request.pr, comment_id: request.comment };
  const { verdict } = await ask(REPLIES, { ...at, body });
  if (verdict.kind !== "ok") throw new Unanswered(verdict);
}

/** 書き終えたら written、替わっていれば moved */
async function write(
  run: Run,
  { judged, replied }: Exclude<Awaited<ReturnType<typeof claimPost>>, string>,
): Promise<"written" | "moved"> {
  const { env, d, request, attempts } = run;
  const { instructs, unclosed } = await postedBefore(env, request);
  const posting = verdictToPost(judged, instructs);
  const page = await readThreads(env, request.pr, await githubAsk(env, d, attempts));
  const step = postStep(page, request, { post: posting, replied });
  if (step === "moved") return step;
  // 閉じる権限の無いリポジトリで、push のたびに同じ返信を重ねない
  const said = step !== "reply" || (posting === "close" && unclosed);
  if (!said) await reply(run, postBody(request, { judged, post: posting }));
  await noteReplied(env, { id: request.id, now: d.now() }, posting);
  if (posting === "close" && step !== "written")
    await closeThread(env, d, { thread: request.thread, attempts });
  return "written";
}

/** App に権限が無くてトークンを作れないのは、受け直しても同じ */
function verdictOf(error: unknown): GithubVerdict {
  if (error instanceof Unanswered) return error.verdict;
  return error instanceof UnmadeWriteToken && error.refused ? { kind: "fatal" } : RETRY;
}

/** 受け直すなら、その秒数を返す */
async function post(run: Run): Promise<number | null> {
  const { env, d, request } = run;
  const { id, pr } = request;
  if (isShadow(env.DIRECTOR_MODE)) {
    await endPost(env, { id, now: d.now() }, "shadow");
    return null;
  }
  const claimed = await claimPost(env, id, d.now());
  if (claimed === "none") return null;
  if (claimed === "busy") return POST_LEASE_MS / 1000;
  const end = await write(run, claimed);
  await endPost(env, { id, now: d.now() }, end);
  if (end === "moved") await searchAgain({ env, pr });
  return null;
}

async function failed({ env, d, request, attempts }: Run, error: unknown): Promise<number | null> {
  const { id, pr } = request;
  console.error("スレッドの判定を GitHub に書けませんでした", pr, error);
  const verdict = verdictOf(error);
  // 印が切れてから受け直す。返信が GitHub の読みに出るのも、その間に待てる
  if (verdict.kind === "retry" && writeResult(verdict, "written", attempts) === "retry")
    return Math.max(verdict.delaySeconds, POST_LEASE_MS / 1000);
  await endPost(env, { id, now: d.now() }, "failed").catch((error_: unknown) => {
    console.error("判定を書けなかったことを D1 に残せませんでした", pr, error_);
  });
  return null;
}

export async function handleThreadPost(
  message: Message<unknown>,
  request: ThreadPostRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  // 止めた間に捨てた分は、時間を置いて判定からやり直す（review-threads-store.ts の takeBatch）
  if (isPaused(env.DIRECTOR_MODE) || !judgesReviewThreads(env)) {
    message.ack();
    return;
  }
  const run = { env, d, request, attempts: message.attempts };
  const delaySeconds = await post(run).catch((error: unknown) => failed(run, error));
  if (delaySeconds === null) message.ack();
  else message.retry({ delaySeconds });
}
