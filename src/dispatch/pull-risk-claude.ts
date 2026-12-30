import type Anthropic from "@anthropic-ai/sdk";

import { askReading } from "./claude-reading.ts";
import { claudeClient } from "./claude.ts";
import { readTool } from "./core/ask-reading.ts";
import { costOf } from "./core/pull-risk-cost.ts";
import {
  RISK_ANSWER_SCHEMA,
  riskAnswer,
  riskInstructions,
  riskQuestion,
  type TargetPull,
  type Verdict,
  withOwners,
} from "./core/pull-risk.ts";
import type { Deps } from "./deps.ts";
import type { RiskReader } from "./pull-risk-read.ts";
import { addCost, noteRisk, type RiskAt, type RiskUse, startRun } from "./pull-risk-store.ts";
import type { Read, Target } from "./pull-risk-target.ts";
import { type ClaudeKey, withClaudeKeys } from "./stored-claude-key.ts";

/** PR の危なさを、登録したキーで Claude API に聞く所 */

const CLAUDE_TIMEOUT_MS = 4 * 60_000;

export type ClaudeRun = { env: Env; d: Deps; at: RiskAt; keys: ClaudeKey[]; reader: RiskReader };
const READ_TOOL = readTool("PR が変える前の、向き先のブランチの");

const costOfUsage = (usage: Anthropic.Usage): number =>
  costOf({
    input: usage.input_tokens,
    cacheWrite: usage.cache_creation_input_tokens ?? 0,
    cacheRead: usage.cache_read_input_tokens ?? 0,
    output: usage.output_tokens,
  });

type Judged = { verdict: Verdict; used?: RiskUse | undefined };

/** もう判定が済んでいれば null */
async function askClaude(
  { env, d, at, keys, reader }: ClaudeRun,
  pull: TargetPull,
  { system, question }: { system: string; question: string },
): Promise<Judged | null> {
  if (!(await startRun(env, at))) return null;
  let cost = 0;
  try {
    const { reply, keyTail } = await withClaudeKeys({ env, now: at.now }, keys, (apiKey) =>
      askReading(claudeClient(apiKey, d.fetch, CLAUDE_TIMEOUT_MS), {
        system,
        question,
        schema: RISK_ANSWER_SCHEMA,
        tool: READ_TOOL,
        read: (path) => reader.file(path, pull.baseSha),
        now: d.now,
        started: at.started,
        bill: (usage) => {
          cost += costOfUsage(usage);
        },
      }),
    );
    const { stop, text, ...used } = reply;
    return { verdict: riskAnswer(stop, text), used: { ...used, keyTail } };
  } finally {
    await addCost(env, at, cost);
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
