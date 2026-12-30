import { Unanswered } from "./app-github.ts";
import { claudeErrorOf } from "./claude.ts";
import { claudeFailure, labelRetryDelay } from "./core/issue-label.ts";

/** GitHub か Claude API の失敗で、判定が終わらなかったときの扱い（PR の危なさと、レビューのスレッドの判定が使う） */

/** retry のほかは、受け直しても同じ */
export type JudgeFailure = "retry" | "bad-key" | "billing" | "spend-limit" | "rejected" | "gave-up";

type Failure = { result: JudgeFailure; httpStatus: number | null; delaySeconds: number };

function failureOf(error: unknown, attempts: number): Failure {
  if (error instanceof Unanswered) {
    const { verdict } = error;
    return verdict.kind === "retry"
      ? { result: "retry", httpStatus: null, delaySeconds: verdict.delaySeconds }
      : { result: "gave-up", httpStatus: null, delaySeconds: 0 };
  }
  const failure = claudeErrorOf(error);
  return {
    result: claudeFailure(failure) as JudgeFailure,
    httpStatus: failure.status,
    delaySeconds: labelRetryDelay(attempts, failure.retryAfter),
  };
}

/** D1 に書けないなど、GitHub とも Claude とも関わらない失敗は、受け直す */
export function judgeFailureOf(error: unknown, attempts: number): Failure {
  try {
    return failureOf(error, attempts);
  } catch (error_) {
    console.error("判定できませんでした", error_);
    return { result: "retry", httpStatus: null, delaySeconds: labelRetryDelay(attempts) };
  }
}
