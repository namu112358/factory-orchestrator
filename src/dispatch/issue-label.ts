import { isPaused } from "../director/contract.ts";
import type { Assessment } from "../flow/core/assessment.ts";
import { isIssueLabelRequest } from "../github/core/issue-label-request.ts";
import { isPullRiskRequest } from "../github/core/pull-risk-request.ts";
import { askByRoutine, askRoutines } from "./ask-routine.ts";
import {
  hasEveryKind,
  isFinished,
  ISSUE_LABEL_MAX_ATTEMPTS,
  labelRetryDelay,
  type LabelRunResult,
  labelSettings,
  type OpenIssue,
  storedAnswer,
} from "./core/issue-label.ts";
import type { RoutinePort } from "./core/port-shapes.ts";
import { defaultDeps, type Deps } from "./deps.ts";
import { chooseByClaude } from "./issue-label-claude.ts";
import { mayAskRoutine } from "./issue-label-routine.ts";
import {
  apply,
  END,
  finish,
  readIssue,
  type Run,
  settle,
  type Step,
  type Stop,
} from "./issue-label-run.ts";
import { noteLabelRun, readLabelRun } from "./issue-label-store.ts";
import { accountOf } from "./label-ask.ts";
import { handlePullRisk } from "./pull-risk.ts";
import { type ClaudeKey, claudeKeysOf } from "./stored-claude-key.ts";
import { REPOSITORY } from "./write.ts";

type Judges = { routines: RoutinePort[]; keys: ClaudeKey[] };

/** before: 前の記録の結果。waiting なら、書いた人はもう確かめてある（聞き直して GitHub が答えないと、待っている答えを捨てる） */
async function routinesFor(
  { env, d, attempts }: Run,
  { routines }: Judges,
  { before, json }: { before: string | null; json: unknown },
): Promise<RoutinePort[]> {
  // 受け直しを使い切ったら、待つと依頼が捨てられるので頼まない
  if (routines.length === 0 || attempts >= ISSUE_LABEL_MAX_ATTEMPTS) return [];
  return before === "waiting" || (await mayAskRoutine(env, d, json)) ? routines : [];
}

/** 登録した Routine に頼み、駄目なら Claude API に聞く */
async function ask(
  run: Run,
  judges: Judges,
  given: { before: string | null; json: unknown; issue: OpenIssue },
): Promise<Step<Assessment>> {
  const { keys } = judges;
  const outcome = await askByRoutine(run.env, run.d, {
    routines: await routinesFor(run, judges, given),
    asked: { kind: "issue-label", subject: String(run.issue) },
    context: { issue: run.issue },
    attempts: run.attempts,
    // 月の上限などで使えそうにないキーは、控えに数えない（起動の 1 回の失敗で、見立てが終わってしまう）
    fallback: keys.some(({ unsure }) => !unsure),
  });
  if (outcome.kind === "elsewhere") return { stop: END };
  if (outcome.kind === "wait")
    return { stop: { ...outcome, kind: "retry", httpStatus: null, result: "waiting" } };
  return keys.length > 0
    ? chooseByClaude(run, keys, given.issue)
    : settle(run, { result: "no-key" }, { stop: END });
}

/** 受け直しの間に付ける要が無くなったら、前の記録（before）を終わりに書き換える */
async function decide(run: Run, judges: Judges, before: string | null): Promise<Step<Assessment>> {
  const read = await readIssue(run);
  if ("stop" in read) return read;
  const { issue, json } = read.value;
  if (issue !== null && !hasEveryKind(issue.labels))
    return ask(run, judges, { before, json, issue });
  return { stop: before === null ? END : await finish(run, "unchanged") };
}

async function choose(run: Run, before: string | null): Promise<Step<Assessment>> {
  const { env, d } = run;
  const routines = await askRoutines(env);
  const keys = await claudeKeysOf(env, accountOf(env), d.now());
  if (routines.length + keys.length > 0) return decide(run, { routines, keys }, before);
  return { stop: before === null ? END : await finish(run, "no-key") };
}

async function labelIssue(run: Run): Promise<Stop> {
  const before = await readLabelRun(run.env, run.issue);
  if (before !== null && isFinished(before.result)) return END;
  const { result = null, labels = "" } = before ?? {};
  const kept = storedAnswer(labels);
  const step = kept === null ? await choose(run, result) : { value: kept };
  return "stop" in step ? step.stop : apply(run, step.value);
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
  let stop: Stop;
  try {
    stop = await labelIssue(run);
  } catch (error) {
    console.error("Issue にラベルを付けられませんでした", run.issue, error);
    stop = { kind: "retry", delaySeconds: labelRetryDelay(run.attempts), httpStatus: null };
  }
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
 * 作られた Issue に、見立てのラベル（危険度・手間・優先度）を、判定用の Routine で（使えなければ Claude API で）選んで付ける
 * （docs/design/worker.md）。
 * 付けるのは仮の見立てで、確定はリファインメントの回がする。オーケストレーターのラベルの写し（`LabelSync`）では送らない
 * （見立てのラベルを含む写しは、確定を書いたものとして数えられる。src/flow/core/assessment.ts の wroteAssessment）。
 * Routine もキーも登録していないアカウント・止め札では何もしない。影では、選んだものを記録するだけ。
 * 同じキューで、PR の危なさの判定も受ける（pull-risk.ts。Claude API に聞くものを、GitHub への写しと分けるため）
 */
export async function handleIssueLabelBatch(
  batch: MessageBatch<unknown>,
  env: Env,
  deps: Partial<Deps> = {},
): Promise<void> {
  const d = { ...defaultDeps(), ...deps };
  const settings = labelSettings(env as unknown as Record<string, unknown>);
  for (const message of batch.messages) {
    const body = message.body;
    const risk = isPullRiskRequest(body);
    if (!risk && !isIssueLabelRequest(body)) {
      console.error("Issue のラベル付けの頼みの形が合いません", message.id);
      message.ack();
    } else if (isPaused(env.DIRECTOR_MODE) || !REPOSITORY.test(env.GITHUB_REPOSITORY)) {
      message.ack();
    } else if (risk) {
      await handlePullRisk(message, body, env, d);
    } else {
      await handleOne(message, { env, d, issue: body.issue, attempts: message.attempts, settings });
    }
  }
}
