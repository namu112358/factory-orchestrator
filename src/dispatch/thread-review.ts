/**
 * 第三者役の判定を、閉じた役の判定を見せずに別の AI に見直させ、D1 に残す受け手（docs/design/worker.md の「判定の週ごとの見直し」）。
 * 頼むのは thread-review-pick.ts。GitHub には書かない
 */
import { judgesReviewThreads } from "../repository/repository.ts";
import { askByRoutine, askRoutines } from "./ask-routine.ts";
import { askReading } from "./claude-reading.ts";
import { claudeClient } from "./claude.ts";
import { readTool } from "./core/ask-reading.ts";
import { ISSUE_LABEL_MAX_ATTEMPTS } from "./core/issue-label.ts";
import { apiAnswer } from "./core/thread-judge.ts";
import {
  REVIEW_ANSWER_SCHEMA,
  REVIEW_READ_PATH,
  reviewAnswers,
  reviewFileOf,
  reviewInstructions,
  reviewMaterial,
  type Shown,
  type ThreadReviewRequest,
} from "./core/thread-review.ts";
import type { Deps } from "./deps.ts";
import { githubAsk } from "./github-ask.ts";
import { judgeFailureOf } from "./judge-failure.ts";
import { accountOf } from "./label-ask.ts";
import { riskReader } from "./pull-risk-read.ts";
import { type ClaudeKey, claudeKeysOf, withClaudeKeys } from "./stored-claude-key.ts";
import { keepReviews, openForReview, REVIEW_GUIDE, type ReviewRun } from "./thread-review-run.ts";
import { noteUnreviewed } from "./thread-review-store.ts";

/** 同じモデルは同じ所を見落とすので、閉じた役が Claude API で使うモデル（JUDGE_MODEL）と変える */
export const REVIEW_MODEL = "claude-opus-5-6";

const CLAUDE_TIMEOUT_MS = 4 * 60_000;
const READ_TOOL = readTool("スレッドを判定したときの commit の", REVIEW_READ_PATH);

async function reviewByClaude(
  run: ReviewRun,
  shown: readonly Shown[],
  { keys, attempts }: { keys: ClaudeKey[]; attempts: number },
): Promise<void> {
  const { env, d, batch } = run;
  const started = d.now();
  const reader = await riskReader(env, d, attempts);
  const { reply } = await withClaudeKeys({ env, now: started }, keys, (apiKey) =>
    askReading(claudeClient(apiKey, d.fetch, CLAUDE_TIMEOUT_MS), {
      model: REVIEW_MODEL,
      system: reviewInstructions(REVIEW_GUIDE),
      question: JSON.stringify(reviewMaterial(shown)),
      schema: REVIEW_ANSWER_SCHEMA,
      tool: READ_TOOL,
      read: async (given) => {
        const file = reviewFileOf(given, shown);
        return file && (await reader.file(file.path, file.ref));
      },
      now: d.now,
      started,
    }),
  );
  await keepReviews(run, reviewAnswers(apiAnswer(reply), shown), {
    by: "claude",
    model: reply.model,
  });
  // 使える答えの無かったものだけが、まだ終わっていない
  await noteUnreviewed(env, { batch, now: d.now() }, "unusable");
}

/** 受け直して続けるなら、その秒数を返す */
async function review(run: ReviewRun, attempts: number): Promise<number | null> {
  const { env, d, batch } = run;
  const last = attempts >= ISSUE_LABEL_MAX_ATTEMPTS;
  const shown = await openForReview(run, last);
  if (shown.length === 0) return null;
  const keys = await claudeKeysOf(env, accountOf(env), d.now());
  const outcome = await askByRoutine(env, d, {
    // 受け直しを使い切ったら、待つと依頼が捨てられるので頼まない
    routines: last ? [] : await askRoutines(env),
    asked: { kind: "thread-review", subject: batch },
    context: { batch },
    attempts,
    fallback: keys.some(({ unsure }) => !unsure),
  });
  if (outcome.kind === "wait") return outcome.delaySeconds;
  if (outcome.kind === "elsewhere") return null;
  await (keys.length > 0
    ? reviewByClaude(run, shown, { keys, attempts })
    : noteUnreviewed(env, { batch, now: d.now() }, "no-key"));
  return null;
}

type At = { env: Env; d: Deps; batch: string; attempts: number };

/** 失敗を残し、受け直すなら、その秒数を返す */
async function noteFailure(error: unknown, { env, d, batch, attempts }: At) {
  const { result, httpStatus, delaySeconds } = judgeFailureOf(error, attempts);
  // 誤りの文は、問いの中身を含みうるので出さない
  console.error("スレッドの判定の見直しが終わりませんでした", batch, httpStatus, result);
  if (result === "retry" && attempts < ISSUE_LABEL_MAX_ATTEMPTS) return delaySeconds;
  const failure = result === "retry" ? "gave-up" : result;
  await noteUnreviewed(env, { batch, now: d.now() }, failure).catch((error_: unknown) => {
    console.error("スレッドの判定の見直しの記録を D1 に書けませんでした", batch, error_);
  });
  return null;
}

export async function handleThreadReview(
  message: Message<unknown>,
  { batch }: ThreadReviewRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  // 頼んだ後に切った分は、また入れたときに頼み直す（thread-review-pick.ts の LOST_MS）
  if (!judgesReviewThreads(env)) {
    message.ack();
    return;
  }
  const { attempts } = message;
  const delaySeconds = await githubAsk(env, d, attempts)
    .then((ask) => review({ env, d, ask, batch }, attempts))
    .catch((error: unknown) => noteFailure(error, { env, d, batch, attempts }));
  if (delaySeconds === null) message.ack();
  else message.retry({ delaySeconds });
}
