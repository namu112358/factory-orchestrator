/**
 * 第三者役の判定を、閉じた役の判定を見せずに別の AI に見直させ、次に、理由と後で起きたことを見せて結論を出させ、D1 に残す受け手
 * （docs/design/worker.md の「判定の週ごとの見直し」と「見直しの結論」）。段ごとに違う所は thread-review-stages.ts。
 * 頼むのは thread-review-pick.ts。GitHub には書かない
 */
import { judgesReviewThreads } from "../repository/core/feature-settings.ts";
import { askReading } from "./claude-reading.ts";
import { claudeClient } from "./claude.ts";
import { ISSUE_LABEL_MAX_ATTEMPTS } from "./core/issue-label.ts";
import { apiAnswer } from "./core/thread-judge.ts";
import { reviewFileOf, type SeenReview, type ThreadReviewRequest } from "./core/thread-review.ts";
import type { Deps } from "./deps.ts";
import { githubAsk } from "./github-ask.ts";
import { judgeFailureOf } from "./judge-failure.ts";
import { judgeRoute } from "./judge-route.ts";
import { riskReader } from "./pull-risk-read.ts";
import { type ClaudeKey, withClaudeKeys } from "./stored-claude-key.ts";
import { askNext } from "./thread-review-pick.ts";
import { keepAnswers, type ReviewRun } from "./thread-review-run.ts";
import { STAGES } from "./thread-review-stages.ts";

/** 同じモデルは同じ所を見落とすので、閉じた役が Claude API で使うモデル（JUDGE_MODEL）と変える */
export const REVIEW_MODEL = "claude-opus-5-6";

const CLAUDE_TIMEOUT_MS = 4 * 60_000;

type Run = ReviewRun & Pick<ThreadReviewRequest, "kind">;

async function reviewByClaude(
  run: Run,
  { material, seen }: { material: object; seen: readonly SeenReview[] },
  { keys, attempts }: { keys: ClaudeKey[]; attempts: number },
): Promise<void> {
  const { env, d, batch, kind } = run;
  const { instructions, schema, tool, answers, note, noteFailure } = STAGES[kind];
  const started = d.now();
  const reader = await riskReader(env, d, attempts);
  const { reply } = await withClaudeKeys({ env, now: started }, keys, (apiKey) =>
    askReading(claudeClient(apiKey, d.fetch, CLAUDE_TIMEOUT_MS), {
      model: REVIEW_MODEL,
      system: instructions,
      question: JSON.stringify(material),
      schema,
      tool,
      read: async (given) => {
        const file = reviewFileOf(given, seen);
        return file && (await (file.patch ? reader.patch : reader.file)(file.path, file.ref));
      },
      now: d.now,
      started,
    }),
  );
  const by = { by: "claude", model: reply.model } as const;
  await keepAnswers(run, answers(apiAnswer(reply), seen), { instructions, note, ...by });
  // 使える答えの無かったものだけが、まだ終わっていない
  await noteFailure(env, { batch, now: d.now() }, "unusable");
}

/** 受け直して続けるなら、その秒数を返す */
async function review(run: Run, attempts: number): Promise<number | null> {
  const { env, d, batch, kind } = run;
  const opened = await STAGES[kind].open(run, attempts >= ISSUE_LABEL_MAX_ATTEMPTS);
  if (opened === null) return null;
  const route = await judgeRoute(env, d, {
    asked: { kind, subject: batch },
    context: { batch },
    attempts,
    // 件数は週ごとに決まっているので、外の人の指摘でも、起動の上限を使い切られない
    mayFire: () => Promise.resolve(true),
  });
  if (route.kind === "wait") return route.delaySeconds;
  if (route.kind === "api") {
    const { keys } = route;
    await (keys.length === 0
      ? STAGES[kind].noteFailure(env, { batch, now: d.now() }, "no-key")
      : reviewByClaude(run, opened, { keys, attempts }));
  }
  return null;
}

type At = Pick<Run, "env" | "d" | "batch" | "kind"> & { attempts: number };

/** 失敗を残し、受け直すなら、その秒数を返す */
async function endFailed(error: unknown, { env, d, batch, kind, attempts }: At) {
  const { result, httpStatus, delaySeconds } = judgeFailureOf(error, attempts);
  // 誤りの文は、問いの中身を含みうるので出さない
  console.error("スレッドの判定の見直しが終わりませんでした", kind, batch, httpStatus, result);
  if (result === "retry" && attempts < ISSUE_LABEL_MAX_ATTEMPTS) return delaySeconds;
  const failure = result === "retry" ? "gave-up" : result;
  await STAGES[kind].noteFailure(env, { batch, now: d.now() }, failure).catch((error_: unknown) => {
    console.error("スレッドの判定の見直しの記録を D1 に書けませんでした", batch, error_);
  });
  return null;
}

export async function handleThreadReview(
  message: Message<unknown>,
  { kind, batch }: ThreadReviewRequest,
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
    .then((ask) => review({ env, d, ask, batch, kind }, attempts))
    .catch((error: unknown) => endFailed(error, { env, d, batch, kind, attempts }));
  if (delaySeconds !== null) {
    message.retry({ delaySeconds });
    return;
  }
  await askNext(env, kind, d.now());
  message.ack();
}
