import { isPaused } from "../director/contract.ts";
import { isIssueLabelRequest } from "../github/core/issue-label-request.ts";
import { isPullRiskRequest } from "../github/core/pull-risk-request.ts";
import {
  isFinished,
  ISSUE_LABEL_MAX_ATTEMPTS,
  labelRetryDelay,
  type LabelRunResult,
  type LabelSettings,
  labelSettings,
  storedAnswer,
} from "./core/issue-label.ts";
import { isThreadJudgeRequest } from "./core/thread-judge.ts";
import { isThreadReviewRequest } from "./core/thread-review.ts";
import { defaultDeps, type Deps } from "./deps.ts";
import { choose } from "./issue-label-choose.ts";
import { apply, END, finish, type Run, type Stop } from "./issue-label-run.ts";
import { type LabelRun, noteLabelRun, readLabelRun } from "./issue-label-store.ts";
import { handlePullRisk } from "./pull-risk.ts";
import { handleThreadJudge } from "./thread-judge.ts";
import { handleThreadReview } from "./thread-review.ts";
import { REPOSITORY } from "./write.ts";

async function labelFrom(run: Run, before: LabelRun | null): Promise<Stop> {
  const { result = null, labels = "" } = before ?? {};
  const kept = storedAnswer(labels);
  const step = kept === null ? await choose(run, result) : { value: kept };
  return "stop" in step ? step.stop : apply(run, step.value);
}

async function labelIssue(run: Run): Promise<Stop> {
  const before = await readLabelRun(run.env, run.issue);
  return before !== null && isFinished(before.result) ? END : labelFrom(run, before);
}

async function labelSafely(run: Run): Promise<Stop> {
  try {
    return await labelIssue(run);
  } catch (error) {
    console.error("Issue にラベルを付けられませんでした", run.issue, error);
    return { kind: "retry", delaySeconds: labelRetryDelay(run.attempts), httpStatus: null };
  }
}

/** 記録を書けなくても、受け直すかどうかは変えない */
async function noteSafely(run: Run, result: LabelRunResult, httpStatus: number | null) {
  try {
    await noteLabelRun(run.env, { issue: run.issue, now: run.d.now() }, { result, httpStatus });
  } catch (error) {
    console.error("Issue のラベル付けの記録を D1 に書けませんでした", run.issue, error);
  }
}

async function handleOne(message: Message<unknown>, run: Run): Promise<void> {
  const stop = await labelSafely(run);
  if (stop.kind === "end") {
    message.ack();
    return;
  }
  const gaveUp = run.attempts >= ISSUE_LABEL_MAX_ATTEMPTS;
  await noteSafely(run, gaveUp ? "gave-up" : (stop.result ?? "retry"), stop.httpStatus);
  if (gaveUp) {
    console.error("Issue のラベル付けをあきらめました", run.issue);
    message.ack();
    return;
  }
  message.retry({ delaySeconds: stop.delaySeconds });
}

/**
 * 止め札の間に来た依頼。捨てると、途中の記録が「Routine の答え待ち」などのまま残るので、止めたことを残して終える。
 * 記録の無い Issue には残さない。D1 に書けなければ、捨てずに受け直す
 */
async function closePaused(message: Message<unknown>, run: Run): Promise<void> {
  try {
    const before = await readLabelRun(run.env, run.issue);
    if (before !== null && !isFinished(before.result)) await finish(run, "paused");
    message.ack();
  } catch (error) {
    console.error("止め札にしたことを D1 に書けませんでした", run.issue, error);
    message.retry({ delaySeconds: labelRetryDelay(run.attempts) });
  }
}

async function handleJudging(message: Message<unknown>, env: Env, d: Deps): Promise<void> {
  const { body } = message;
  if (isPullRiskRequest(body)) await handlePullRisk(message, body, env, d);
  else if (isThreadJudgeRequest(body)) await handleThreadJudge(message, body, env, d);
  else if (isThreadReviewRequest(body)) await handleThreadReview(message, body, env, d);
}

async function handleMessage(
  message: Message<unknown>,
  env: Env,
  d: Deps,
  settings: LabelSettings,
): Promise<void> {
  const body = message.body;
  const known = [
    isPullRiskRequest,
    isThreadJudgeRequest,
    isThreadReviewRequest,
    isIssueLabelRequest,
  ];
  if (!known.some((matches) => matches(body))) {
    console.error("Issue のラベル付けの頼みの形が合いません", message.id);
    message.ack();
  } else if (!REPOSITORY.test(env.GITHUB_REPOSITORY)) {
    message.ack();
  } else if (isIssueLabelRequest(body)) {
    const run = { env, d, issue: body.issue, attempts: message.attempts, settings };
    await (isPaused(env.DIRECTOR_MODE) ? closePaused : handleOne)(message, run);
  } else if (isPaused(env.DIRECTOR_MODE)) {
    message.ack();
  } else {
    await handleJudging(message, env, d);
  }
}

/**
 * 作られた Issue に、見立てのラベル（危険度・手間・優先度）を、判定用の Routine で（使えなければ Claude API で）選んで付ける
 * （docs/design/worker.md）。
 * 付けるのは仮の見立てで、確定はリファインメントの回がする。オーケストレーターのラベルの写し（`LabelSync`）では送らない
 * （見立てのラベルを含む写しは、確定を書いたものとして数えられる。src/flow/core/assessment.ts の wroteAssessment）。
 * Routine もキーも登録していないアカウントでは何もしない。止め札では、途中の記録を終えるだけ。影では、選んだものを記録するだけ。
 * 同じキューで、PR の危なさの判定と、レビューのスレッドの判定・その見直しも受ける（pull-risk.ts・thread-judge.ts・thread-review.ts。Claude API に聞くものを、GitHub への写しと分けるため）
 */
export async function handleIssueLabelBatch(
  batch: MessageBatch<unknown>,
  env: Env,
  deps: Partial<Deps> = {},
): Promise<void> {
  const d = { ...defaultDeps(), ...deps };
  const settings = labelSettings(env as unknown as Record<string, unknown>);
  for (const message of batch.messages) await handleMessage(message, env, d, settings);
}
