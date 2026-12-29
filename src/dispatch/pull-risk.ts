/**
 * PR の危なさを Claude に判定させ、D1 に残す受け手（docs/design/worker.md の「PR の危なさの判定」）。今の判定と並べて比べる間は、
 * PR に何も書かない
 */
import type { PullRiskRequest } from "../github/core/pull-risk-request.ts";
import { namingOf } from "../repository/naming.ts";
import { Unanswered } from "./app-github.ts";
import { askByRoutine, askRoutines } from "./ask-routine.ts";
import { claudeErrorOf } from "./claude.ts";
import { claudeFailure, ISSUE_LABEL_MAX_ATTEMPTS, labelRetryDelay } from "./core/issue-label.ts";
import type { RoutinePort } from "./core/port-shapes.ts";
import {
  isSettled,
  keptVerdict,
  type RiskRunResult,
  type TargetPull,
  type Verdict,
} from "./core/pull-risk.ts";
import type { Deps } from "./deps.ts";
import { accountOf } from "./label-ask.ts";
import { type ClaudeRun, judgeByClaude } from "./pull-risk-claude.ts";
import { riskReader } from "./pull-risk-read.ts";
import { leaveUnfinished, noteRisk, readRiskRuns, type RiskAt } from "./pull-risk-store.ts";
import { type Read, readPull, type Target, targetOf } from "./pull-risk-target.ts";
import { claudeKeysOf } from "./stored-claude-key.ts";

type Run = ClaudeRun & { routines: RoutinePort[]; attempts: number };

/**
 * 頼んでよい Routine。fork からの PR では起動しない（起動の回数の上限と契約の枠は、人の作業と実装の Routine も使うので、
 * だれでも出せる PR で使い切らせない）。受け直しを使い切ったら、待つと依頼が捨てられるので頼まない
 */
const routinesFor = ({ routines, attempts }: Run, { fromOutside }: TargetPull): RoutinePort[] =>
  fromOutside || attempts >= ISSUE_LABEL_MAX_ATTEMPTS ? [] : routines;

/** キーが無くて、代わりに聞けない。もともと Routine に頼まない PR では何も残さない */
async function giveUp({ env, d, at }: Run, { fromOutside }: TargetPull): Promise<void> {
  if (!fromOutside) await noteRisk(env, { ...at, now: d.now() }, { result: "gave-up" });
}

/** 登録した Routine に頼み、駄目なら Claude API に聞く。答えを待つなら、受け直すまでの秒数を返す */
async function judge(
  run: Run,
  target: Target,
  read: Exclude<Read, { verdict: Verdict }>,
): Promise<number | null> {
  const { env, d, at, keys, attempts } = run;
  const { pull } = target;
  const outcome = await askByRoutine(env, d, {
    routines: routinesFor(run, pull),
    asked: { kind: "pull-risk", subject: `${at.pr}@${at.sha}` },
    context: { pr: at.pr, sha: at.sha },
    attempts,
    // 月の上限などで休ませているキーは、控えに数えない（起動の 1 回の失敗で、判定が終わってしまう）
    fallback: keys.some(({ resting }) => !resting),
  });
  if (outcome.kind === "elsewhere") return null;
  if (outcome.kind === "wait") {
    await noteRisk(env, { ...at, now: d.now() }, { result: "waiting" });
    return outcome.delaySeconds;
  }
  await (keys.length > 0 ? judgeByClaude(run, target, read) : giveUp(run, pull));
  return null;
}

/** 前の commit の重い段があれば、読まずに引き継ぐ */
async function decide(run: Run, target: Target, before: string | null): Promise<number | null> {
  const kept = keptVerdict(before);
  const read = kept === null ? await readPull(run.reader, target.pull) : { verdict: kept };
  if (!("verdict" in read)) return judge(run, target, read);
  const { verdict } = read;
  await noteRisk(run.env, { ...run.at, now: run.d.now() }, { result: "judged", verdict });
  return null;
}

/** 判定しない PR と、もう判定した commit では何も残さない。受け直すなら、その秒数を返す */
async function judgePull(env: Env, d: Deps, at: RiskAt, attempts: number): Promise<number | null> {
  const before = await readRiskRuns(env, at);
  const routines = await askRoutines(env);
  const keys = await claudeKeysOf(env, accountOf(env), at.now);
  if (isSettled(before.result) || routines.length + keys.length === 0) return null;
  const reader = await riskReader(env, d, attempts);
  const target = await targetOf(reader, at, namingOf(env).baseBranch);
  if (target !== null)
    return decide({ env, d, at, keys, reader, routines, attempts }, target, before.level);
  await leaveUnfinished(env, at);
  return null;
}

type Failure = { result: RiskRunResult; httpStatus: number | null; delaySeconds: number };

function failureOf(error: unknown, attempts: number): Failure {
  if (error instanceof Unanswered) {
    const { verdict } = error;
    return verdict.kind === "retry"
      ? { result: "retry", httpStatus: null, delaySeconds: verdict.delaySeconds }
      : { result: "gave-up", httpStatus: null, delaySeconds: 0 };
  }
  const failure = claudeErrorOf(error);
  return {
    result: claudeFailure(failure) as RiskRunResult,
    httpStatus: failure.status,
    delaySeconds: labelRetryDelay(attempts, failure.retryAfter),
  };
}

/** D1 に書けないなど、GitHub とも Claude とも関わらない失敗は、受け直す */
function safeFailureOf(error: unknown, attempts: number): Failure {
  try {
    return failureOf(error, attempts);
  } catch (error_) {
    console.error("PR の危なさを判定できませんでした", error_);
    return { result: "retry", httpStatus: null, delaySeconds: labelRetryDelay(attempts) };
  }
}

/** 失敗を残し、受け直すなら、その秒数を返す */
async function noteFailure(
  error: unknown,
  { env, d, at, attempts }: { env: Env; d: Deps; at: RiskAt; attempts: number },
): Promise<number | null> {
  const { result, httpStatus, delaySeconds } = safeFailureOf(error, attempts);
  const again = result === "retry" && attempts < ISSUE_LABEL_MAX_ATTEMPTS;
  const last = result === "retry" && !again ? "gave-up" : result;
  // 誤りの文は、問いの中身を含みうるので出さない
  console.error("PR の危なさの判定が終わりませんでした", at.pr, httpStatus, last);
  await noteRisk(env, { ...at, now: d.now() }, { result: last, httpStatus }).catch(
    (error_: unknown) => {
      console.error("PR の危なさの判定の記録を D1 に書けませんでした", at.pr, error_);
    },
  );
  return again ? delaySeconds : null;
}

export async function handlePullRisk(
  message: Message<unknown>,
  { pr, sha }: PullRiskRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  const started = d.now();
  const at = { pr, sha, started, now: started };
  const { attempts } = message;
  const delaySeconds = await judgePull(env, d, at, attempts).catch((error: unknown) =>
    noteFailure(error, { env, d, at, attempts }),
  );
  if (delaySeconds === null) message.ack();
  else message.retry({ delaySeconds });
}
