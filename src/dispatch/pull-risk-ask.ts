import type Anthropic from "@anthropic-ai/sdk";

import { costOf } from "./core/pull-risk-caps.ts";
import {
  MAX_ANSWER_TOKENS,
  MAX_READS,
  MAX_TURNS,
  READ_TOOL,
  readPathOf,
  readProblem,
  RISK_ANSWER_SCHEMA,
  riskAnswer,
  type Spent,
  type Verdict,
} from "./core/pull-risk.ts";

/** 今の判定と比べられるよう、同じモデルと同じ深さで聞く。替えたら core/pull-risk-caps.ts の単価も替える */
const MODEL = "claude-opus-5-5";

/** キューの受け手は 15 分で切られるので、これを過ぎたら、道具を渡さずに答えさせる */
const READING_LIMIT_MS = 6 * 60_000;

type RiskReply = {
  verdict: Verdict;
  model: string;
  reads: number;
  input: number;
  output: number;
};

type Asking = {
  system: string;
  question: string;
  read: (path: string) => Promise<string | null>;
  now: () => number;
  /** 受け手が動き始めた時刻。キーを替えて初めから聞き直しても、数え直さない */
  started: number;
  /** 使った費用を足す所。途中で失敗しても、キーを替えても、それまでの分が残る */
  bill: { cost: number };
};

async function readFor(
  block: Anthropic.ToolUseBlock,
  spent: Spent,
  read: Asking["read"],
): Promise<Anthropic.ToolResultBlockParam> {
  const result = (content: string, is_error: boolean) => ({
    type: "tool_result" as const,
    tool_use_id: block.id,
    content,
    is_error,
  });
  if (spent.reads >= MAX_READS) return result("読める回数を使い切った", true);
  spent.reads++;
  const path = readPathOf(block.input);
  if (path === null) return result("パスの形が合わない", true);
  const file = await read(path).catch(() => undefined);
  const problem = readProblem(file, spent);
  if (problem !== null) return result(problem, true);
  spent.chars += file?.length ?? 0;
  return result(file ?? "", false);
}

const inputOf = (usage: Anthropic.Usage): number =>
  usage.input_tokens +
  (usage.cache_creation_input_tokens ?? 0) +
  (usage.cache_read_input_tokens ?? 0);

const textIn = (content: readonly Anthropic.ContentBlock[]): string =>
  content.map((block) => (block.type === "text" ? block.text : "")).join("");

async function readAll(
  content: readonly Anthropic.ContentBlock[],
  spent: Spent,
  read: Asking["read"],
): Promise<Anthropic.ToolResultBlockParam[]> {
  const results: Anthropic.ToolResultBlockParam[] = [];
  for (const block of content)
    if (block.type === "tool_use") results.push(await readFor(block, spent, read));
  return results;
}

/** 1 本のキーで、初めから答えまで聞く */
export async function askRisk(
  client: Anthropic,
  { system, question, read, now, started, bill }: Asking,
): Promise<RiskReply> {
  const spent: Spent = { reads: 0, chars: 0 };
  const used = { input: 0, output: 0 };
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: question }];
  const mustAnswer = (turn: number): boolean =>
    turn >= MAX_TURNS || spent.reads >= MAX_READS || now() - started > READING_LIMIT_MS;
  for (let turn = 1; ; turn++) {
    const last = mustAnswer(turn);
    const reply = await client.messages.create({
      model: MODEL,
      max_tokens: MAX_ANSWER_TOKENS,
      system,
      messages,
      tools: [READ_TOOL],
      tool_choice: { type: last ? "none" : "auto" },
      cache_control: { type: "ephemeral" },
      output_config: {
        effort: "high",
        format: { type: "json_schema", schema: RISK_ANSWER_SCHEMA },
      },
    });
    const { content, model, stop_reason: stop, usage } = reply;
    used.input += inputOf(usage);
    used.output += usage.output_tokens;
    bill.cost += costOf({
      input: usage.input_tokens,
      cacheWrite: usage.cache_creation_input_tokens ?? 0,
      cacheRead: usage.cache_read_input_tokens ?? 0,
      output: usage.output_tokens,
    });
    if (last || stop !== "tool_use")
      return { verdict: riskAnswer(stop, textIn(content)), model, reads: spent.reads, ...used };
    const results = await readAll(content, spent, read);
    messages.push({ role: "assistant", content }, { role: "user", content: results });
  }
}
