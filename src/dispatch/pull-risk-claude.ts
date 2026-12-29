import { jstDay, jstDayStart } from "../flow/core/jst-day.ts";
import { claudeClient, wasRefused } from "./claude.ts";
import { reserveFor, riskCaps, type RiskCapVars } from "./core/pull-risk-caps.ts";
import {
  riskInstructions,
  riskQuestion,
  type TargetPull,
  type Verdict,
  withOwners,
} from "./core/pull-risk.ts";
import type { Deps } from "./deps.ts";
import { askRisk } from "./pull-risk-ask.ts";
import type { RiskReader } from "./pull-risk-read.ts";
import { noteRisk, type RiskAt, type RiskUse, settleCost, takeRun } from "./pull-risk-store.ts";
import type { Read, Target } from "./pull-risk-target.ts";
import { type ClaudeKey, withClaudeKeys } from "./stored-claude-key.ts";

/** PR の危なさを、登録したキーで Claude API に聞く所 */

const CLAUDE_TIMEOUT_MS = 4 * 60_000;

export type ClaudeRun = { env: Env; d: Deps; at: RiskAt; keys: ClaudeKey[]; reader: RiskReader };
type Judged = { verdict: Verdict; used?: RiskUse | undefined };

/** 聞けないとき（上限・判定済み）は null */
async function askClaude(
  { env, d, at, keys, reader }: ClaudeRun,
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

/** 読んだ材料を Claude API に聞き、残す */
export async function judgeByClaude(
  run: ClaudeRun,
  { pull, criteria }: Target,
  { material, codeowners, owned }: Exclude<Read, { verdict: Verdict }>,
): Promise<void> {
  const answer = await askClaude(run, pull, {
    system: riskInstructions({ criteria, codeowners }),
    question: riskQuestion(material),
  });
  if (answer === null) return;
  const verdict = withOwners(answer.verdict, owned);
  await noteRisk(
    run.env,
    { ...run.at, now: run.d.now() },
    { result: "judged", ...answer, verdict },
  );
}
