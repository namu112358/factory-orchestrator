import { jstDay, jstDayStart } from "../flow/core/jst-day.ts";
/**
 * PR の危なさを Claude に判定させ、D1 に残す受け手（docs/design/worker.md の「PR の危なさの判定」）。今の判定と並べて比べる間は、
 * PR に何も書かない
 */
import type { PullRiskRequest } from "../github/core/pull-risk-request.ts";
import { namingOf } from "../repository/naming.ts";
import { Unanswered } from "./app-github.ts";
import { claudeClient, claudeErrorOf } from "./claude.ts";
import { ownedPaths } from "./core/codeowners.ts";
import { claudeFailure, ISSUE_LABEL_MAX_ATTEMPTS, labelRetryDelay } from "./core/issue-label.ts";
import {
  isSettled,
  keptVerdict,
  pathsOf,
  RISK_CRITERIA_PATH,
  type RiskCap,
  riskCaps,
  type RiskCapVars,
  riskInstructions,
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
  takeRun,
} from "./pull-risk-store.ts";
import { type ClaudeKey, claudeKeysOf, withClaudeKeys } from "./stored-claude-key.ts";

const CLAUDE_TIMEOUT_MS = 4 * 60_000;

type Run = { env: Env; d: Deps; at: RiskAt; keys: ClaudeKey[]; reader: RiskReader };
/** settled: 待つ間に、同じ commit の判定が済んだ */
type NotAsked = RiskCap | "settled";
type Judged = { verdict: Verdict; used?: RiskUse | undefined };

async function askClaude(
  { env, d, at, keys, reader }: Run,
  pull: TargetPull,
  { system, question }: { system: string; question: string },
): Promise<Judged | NotAsked> {
  const taken = await takeRun(
    env,
    at,
    riskCaps(env as Env & RiskCapVars),
    jstDayStart(jstDay(at.now)),
  );
  if (taken !== "taken") return taken;
  const { reply, keyTail } = await withClaudeKeys({ env, now: at.now }, keys, (apiKey) =>
    askRisk(claudeClient(apiKey, d.fetch, CLAUDE_TIMEOUT_MS), {
      system,
      question,
      read: (path) => reader.file(path, pull.baseSha),
      now: d.now,
      started: at.started,
    }),
  );
  const { verdict, ...used } = reply;
  return { verdict, used: { ...used, keyTail } };
}

async function judge(run: Run, pull: TargetPull, criteria: string): Promise<Judged | NotAsked> {
  const { reader } = run;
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
  const answer = await askClaude(run, pull, {
    system: riskInstructions({ criteria, codeowners }),
    question: riskQuestion({ pull, issues, files, diff: diff ?? "" }),
  });
  if (typeof answer === "string") return answer;
  const { verdict, used } = answer;
  return { verdict: withOwners(verdict, ownedPaths(codeowners, pathsOf(files))), used };
}

/** 判定する PR と、その基準。基準のファイルが無ければ null */
async function targetOf(
  reader: RiskReader,
  { pr, sha }: RiskAt,
  base: string,
): Promise<{ pull: TargetPull; criteria: string } | null> {
  const pull = targetPullOf(await reader.pull(pr), { sha, into: base });
  const criteria = pull && (await ruleFile(reader, pull, RISK_CRITERIA_PATH));
  return pull === null || criteria === null ? null : { pull, criteria };
}

/** 判定しない PR と、もう判定した commit では何も残さない */
async function judgePull(env: Env, d: Deps, at: RiskAt, attempts: number): Promise<void> {
  const before = await readRiskRuns(env, at);
  if (isSettled(before.result)) return;
  const keys = await claudeKeysOf(env, accountOf(env), at.now);
  if (keys.length === 0) return;
  const reader = await riskReader(env, d, attempts);
  const target = await targetOf(reader, at, namingOf(env).baseBranch);
  if (target === null) return leaveUnfinished(env, at);
  const kept = keptVerdict(before.level);
  const judged =
    kept === null
      ? await judge({ env, d, at, keys, reader }, target.pull, target.criteria)
      : { verdict: kept };
  if (judged === "settled") return;
  await noteRisk(
    env,
    { ...at, now: d.now() },
    typeof judged === "string" ? { result: judged } : { result: "judged", ...judged },
  );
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
    await judgePull(env, d, at, message.attempts);
    message.ack();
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
