import { jstDay, jstDayStart } from "../flow/core/jst-day.ts";
/**
 * PR の危なさを Claude に判定させ、D1 に残す受け手（docs/design/worker.md の「PR の危なさの判定」）。今の判定と並べて比べる間は、
 * PR に何も書かない
 */
import type { PullRiskRequest } from "../github/core/pull-risk-request.ts";
import { namingOf } from "../repository/naming.ts";
import { Unanswered } from "./app-github.ts";
import { askByRoutine, askRoutines } from "./ask-routine.ts";
import { claudeClient, claudeErrorOf, wasRefused } from "./claude.ts";
import { ownedPaths } from "./core/codeowners.ts";
import { claudeFailure, ISSUE_LABEL_MAX_ATTEMPTS, labelRetryDelay } from "./core/issue-label.ts";
import type { RoutinePort } from "./core/port-shapes.ts";
import { reserveFor, riskCaps, type RiskCapVars } from "./core/pull-risk-caps.ts";
import {
  isSettled,
  keptVerdict,
  pathsOf,
  RISK_CRITERIA_PATH,
  riskInstructions,
  type RiskMaterial,
  riskQuestion,
  type RiskRunResult,
  type TargetPull,
  targetPullOf,
  tooLarge,
  type Verdict,
  withoutPurpose,
  withOwners,
} from "./core/pull-risk.ts";
import type { Deps } from "./deps.ts";
import { accountOf } from "./label-ask.ts";
import { askRisk } from "./pull-risk-ask.ts";
import { codeownersAt, type RiskReader, riskReader, ruleFile } from "./pull-risk-read.ts";
import {
  leaveUnfinished,
  noteRisk,
  readRiskRuns,
  type RiskAt,
  type RiskUse,
  settleCost,
  takeRun,
} from "./pull-risk-store.ts";
import { type ClaudeKey, claudeKeysOf, withClaudeKeys } from "./stored-claude-key.ts";

const CLAUDE_TIMEOUT_MS = 4 * 60_000;

type Run = { env: Env; d: Deps; at: RiskAt; keys: ClaudeKey[]; reader: RiskReader };
type Judged = { verdict: Verdict; used?: RiskUse | undefined };

/** 聞けないとき（上限・判定済み）は null */
async function askClaude(
  { env, d, at, keys, reader }: Run,
  pull: TargetPull,
  { system, question }: { system: string; question: string },
): Promise<Judged | null> {
  const today = jstDayStart(jstDay(at.now));
  const reserved = reserveFor(system.length + question.length);
  const caps = riskCaps(env as Env & RiskCapVars);
  if (!(await takeRun(env, at, { caps, reserved, dayStart: today }))) return null;
  const bill = { cost: 0 };
  try {
    const { reply, keyTail } = await withClaudeKeys({ env, now: at.now }, keys, (apiKey) =>
      askRisk(claudeClient(apiKey, d.fetch, CLAUDE_TIMEOUT_MS), {
        system,
        question,
        read: (path) => reader.file(path, pull.baseSha),
        now: d.now,
        started: at.started,
        bill,
      }),
    );
    await settleCost(env, at, bill.cost - reserved);
    const { verdict, ...used } = reply;
    return { verdict, used: { ...used, keyTail } };
  } catch (error) {
    if (wasRefused(error)) await settleCost(env, at, bill.cost - reserved);
    throw error;
  }
}

/** 読ませずに決まったか、読んで決めるための材料 */
type Read = { verdict: Verdict } | { material: RiskMaterial; codeowners: string; owned: string[] };

export async function readPull(reader: RiskReader, pull: TargetPull): Promise<Read> {
  const many = tooLarge(pull.changedFiles, "");
  if (many !== null) return { verdict: many };
  const [files, diff, issues, codeowners] = await Promise.all([
    reader.files(pull.number),
    reader.diff(pull.number),
    reader.issues(pull.body),
    codeownersAt(reader, pull),
  ]);
  const unread = tooLarge(pull.changedFiles, diff) ?? withoutPurpose(pull.body, issues);
  if (unread !== null) return { verdict: unread };
  const { number, title, body } = pull;
  return {
    material: { pull: { number, title, body }, issues, files, diff: diff ?? "" },
    codeowners,
    owned: ownedPaths(codeowners, pathsOf(files)),
  };
}

type Target = { pull: TargetPull; criteria: string };

/** 判定する PR と、その基準。基準のファイルが無ければ null */
export async function targetOf(
  reader: RiskReader,
  { pr, sha }: { pr: number; sha: string },
  base: string,
): Promise<Target | null> {
  const pull = targetPullOf(await reader.pull(pr), { sha, into: base });
  const criteria = pull && (await ruleFile(reader, pull, RISK_CRITERIA_PATH));
  return pull === null || criteria === null ? null : { pull, criteria };
}

/**
 * 登録した Routine に頼み、駄目なら Claude API に聞く。答えを待つなら、受け直すまでの秒数を返す。
 * fork からの PR では Routine を起動しない（起動の回数の上限と契約の枠は、人の作業と実装の Routine も使うので、だれでも
 * 出せる PR で使い切らせない）
 */
async function judge(
  run: Run & { routines: RoutinePort[] },
  { pull, criteria }: Target,
  { material, codeowners, owned }: Exclude<Read, { verdict: Verdict }>,
  attempts: number,
): Promise<number | null> {
  const { env, d, at, keys, routines } = run;
  const outcome = await askByRoutine(env, d, {
    routines: pull.fromOutside ? [] : routines,
    asked: { kind: "pull-risk", subject: `${at.pr}@${at.sha}` },
    context: { pr: at.pr, sha: at.sha },
    attempts,
    fallback: keys.length > 0,
  });
  if (outcome.kind === "elsewhere") return null;
  if (outcome.kind === "wait") {
    await noteRisk(env, { ...at, now: d.now() }, { result: "waiting" });
    return outcome.delaySeconds;
  }
  if (keys.length === 0) {
    if (!pull.fromOutside) await noteRisk(env, { ...at, now: d.now() }, { result: "gave-up" });
    return null;
  }
  const answer = await askClaude(run, pull, {
    system: riskInstructions({ criteria, codeowners }),
    question: riskQuestion(material),
  });
  if (answer !== null) {
    const verdict = withOwners(answer.verdict, owned);
    await noteRisk(env, { ...at, now: d.now() }, { result: "judged", ...answer, verdict });
  }
  return null;
}

/** 前の commit の重い段があれば、読まずに引き継ぐ */
async function decide(
  run: Run & { routines: RoutinePort[] },
  target: Target,
  before: string | null,
  attempts: number,
): Promise<number | null> {
  const kept = keptVerdict(before);
  const read = kept === null ? await readPull(run.reader, target.pull) : { verdict: kept };
  if (!("verdict" in read)) return judge(run, target, read, attempts);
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
    return decide({ env, d, at, keys, reader, routines }, target, before.level, attempts);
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

export async function handlePullRisk(
  message: Message<unknown>,
  { pr, sha }: PullRiskRequest,
  env: Env,
  d: Deps,
): Promise<void> {
  const started = d.now();
  const at = { pr, sha, started, now: started };
  try {
    const delaySeconds = await judgePull(env, d, at, message.attempts);
    if (delaySeconds === null) message.ack();
    else message.retry({ delaySeconds });
    return;
  } catch (error) {
    const { result, httpStatus, delaySeconds } = safeFailureOf(error, message.attempts);
    const again = result === "retry" && message.attempts < ISSUE_LABEL_MAX_ATTEMPTS;
    const last = result === "retry" && !again ? "gave-up" : result;
    // 誤りの文は、問いの中身を含みうるので出さない
    console.error("PR の危なさの判定が終わりませんでした", pr, httpStatus, last);
    await noteRisk(env, { ...at, now: d.now() }, { result: last, httpStatus }).catch(
      (error_: unknown) => {
        console.error("PR の危なさの判定の記録を D1 に書けませんでした", pr, error_);
      },
    );
    if (again) message.retry({ delaySeconds });
    else message.ack();
  }
}
