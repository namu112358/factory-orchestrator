/**
 * 対象のスレッドを、PR ごとにまとめて第三者役の AI に判定させ、D1 に残す受け手（docs/design/worker.md の「レビューのスレッドの判定」）。
 * GitHub に書くのは thread-post.ts
 */
import type { ReviewThread } from "../github/core/review-threads.ts";
import { judgesReviewThreads } from "../repository/core/feature-settings.ts";
import { ISSUE_LABEL_MAX_ATTEMPTS } from "./core/issue-label.ts";
import type { ThreadJudgeRequest } from "./core/thread-judge.ts";
import type { Deps } from "./deps.ts";
import { githubAsk } from "./github-ask.ts";
import { judgeFailureOf } from "./judge-failure.ts";
import { judgeRoute } from "./judge-route.ts";
import { canWrite } from "./review-threads-read.ts";
import { judgeThreadsByClaude } from "./thread-judge-claude.ts";
import { type JudgeRun, openBatch } from "./thread-judge-run.ts";
import { noteUndecided } from "./thread-judge-store.ts";

/**
 * 判定用の Routine を起動してよいか。公開のリポジトリではだれでも指摘を書け、起動の回数の上限と契約の枠を使い切られると、実装まで
 * 止まるので、bot（入れるのは管理者）か、書き込みの権限のある人の指摘が 1 つも無ければ起動しない
 */
async function mayFire(env: Env, threads: readonly ReviewThread[]): Promise<boolean> {
  if (threads.some(({ finding }) => finding.by === "bot")) return true;
  const people = new Set(threads.flatMap(({ finding }) => finding.author ?? []));
  for (const login of people) if (await canWrite(env, login)) return true;
  return false;
}

/** 受け直して続けるなら、その秒数を返す */
async function judge(run: JudgeRun, attempts: number): Promise<number | null> {
  const { env, d, pr, batch } = run;
  const open = await openBatch(run);
  if (open === null) return null;
  const route = await judgeRoute(env, d, {
    asked: { kind: "thread-judge", subject: `${pr}@${batch}` },
    context: { pr, batch },
    attempts,
    mayFire: () => mayFire(env, open.threads),
  });
  if (route.kind === "wait") return route.delaySeconds;
  if (route.kind === "elsewhere") return null;
  await (route.keys.length > 0
    ? judgeThreadsByClaude(run, open, { keys: route.keys, attempts })
    : noteUndecided(env, { batch, now: d.now() }, "no-key"));
  return null;
}

type At = { env: Env; d: Deps; pr: number; batch: string; attempts: number };

/** 失敗を残し、受け直すなら、その秒数を返す */
async function noteFailure(
  error: unknown,
  { env, d, pr, batch, attempts }: At,
): Promise<number | null> {
  const { result, httpStatus, delaySeconds } = judgeFailureOf(error, attempts);
  // 誤りの文は、問いの中身を含みうるので出さない
  console.error("レビューのスレッドの判定が終わりませんでした", pr, httpStatus, result);
  if (result === "retry" && attempts < ISSUE_LABEL_MAX_ATTEMPTS) return delaySeconds;
  const failure = result === "retry" ? "gave-up" : result;
  await noteUndecided(env, { batch, now: d.now() }, failure).catch((error_: unknown) => {
    console.error("レビューのスレッドの判定の記録を D1 に書けませんでした", pr, error_);
  });
  return null;
}

export async function handleThreadJudge(
  message: Message<unknown>,
  { pr, batch }: ThreadJudgeRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  // 積んだ後に切った分は、また入れたときに拾い直す（review-threads-store.ts の takeBatch）
  if (!judgesReviewThreads(env)) {
    message.ack();
    return;
  }
  const { attempts } = message;
  const at: At = { env, d, pr, batch, attempts };
  const delaySeconds = await githubAsk(env, d, attempts)
    .then((ask) => judge({ env, d, ask, pr, batch }, attempts))
    .catch((error: unknown) => noteFailure(error, at));
  if (delaySeconds === null) message.ack();
  else message.retry({ delaySeconds });
}
