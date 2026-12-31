import type Anthropic from "@anthropic-ai/sdk";

import {
  MAX_ANSWER_TOKENS,
  MAX_READS,
  MAX_TURNS,
  readPathOf,
  readProblem,
  type readTool,
  type Spent,
} from "./core/ask-reading.ts";

/** ファイルを読ませながら Claude API に聞く所（PR の危なさと、レビューのスレッドの判定が使う） */

/** 今の判定と比べられるよう、同じモデルと同じ深さで聞く。替えたら core/pull-risk-cost.ts の単価も替える */
export const JUDGE_MODEL = "claude-opus-5-5";

/** キューの受け手は 15 分で切られるので、これを過ぎたら、道具を渡さずに答えさせる */
const READING_LIMIT_MS = 6 * 60_000;

/** stop・text: 最後の答えの終わり方と文。読み方は呼ぶ側が決める */
type Reply = {
  stop: string | null;
  text: string;
  model: string;
  reads: number;
  input: number;
  output: number;
};

type Asking = {
  model?: string;
  system: string;
  question: string;
  /** 答えの JSON の形 */
  schema: Record<string, unknown>;
  tool: ReturnType<typeof readTool>;
  read: (path: string) => Promise<string | null>;
  now: () => number;
  /** 受け手が動き始めた時刻。キーを替えて初めから聞き直しても、数え直さない */
  started: number;
  /** 1 回の答えごとに、使ったトークンを渡す所。途中で失敗しても、キーを替えても、それまでの分が残る */
  bill?: (usage: Anthropic.Usage) => void;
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
export async function askReading(
  client: Anthropic,
  { model = JUDGE_MODEL, system, question, schema, tool, read, now, started, bill }: Asking,
): Promise<Reply> {
  const spent: Spent = { reads: 0, chars: 0 };
  const used = { input: 0, output: 0 };
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: question }];
  const mustAnswer = (turn: number): boolean =>
    turn >= MAX_TURNS || spent.reads >= MAX_READS || now() - started > READING_LIMIT_MS;
  for (let turn = 1; ; turn++) {
    const last = mustAnswer(turn);
    const reply = await client.messages.create({
      model,
      max_tokens: MAX_ANSWER_TOKENS,
      system,
      messages,
      tools: [tool],
      tool_choice: { type: last ? "none" : "auto" },
      cache_control: { type: "ephemeral" },
      output_config: {
        effort: "high",
        format: { type: "json_schema", schema },
      },
    });
    const { content, stop_reason: stop, usage } = reply;
    used.input += inputOf(usage);
    used.output += usage.output_tokens;
    bill?.(usage);
    if (last || stop !== "tool_use")
      return { stop, text: textIn(content), model: reply.model, reads: spent.reads, ...used };
    const results = await readAll(content, spent, read);
    messages.push({ role: "assistant", content }, { role: "user", content: results });
  }
}
