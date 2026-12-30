import { askReading } from "./claude-reading.ts";
import { claudeClient } from "./claude.ts";
import { readTool } from "./core/ask-reading.ts";
import {
  apiThreadAnswers,
  seenOf,
  THREAD_ANSWER_SCHEMA,
  threadInstructions,
  threadQuestion,
} from "./core/thread-judge.ts";
import { riskReader } from "./pull-risk-read.ts";
import { type ClaudeKey, withClaudeKeys } from "./stored-claude-key.ts";
import {
  GUIDE,
  type JudgeRun,
  keepAnswers,
  materialOf,
  type OpenBatch,
} from "./thread-judge-run.ts";

/** スレッドの判定を、登録したキーで Claude API に聞く所 */

const CLAUDE_TIMEOUT_MS = 4 * 60_000;
const READ_TOOL = readTool("PR の頭の commit の");

export async function judgeThreadsByClaude(
  run: JudgeRun,
  open: OpenBatch,
  { keys, attempts }: { keys: ClaudeKey[]; attempts: number },
): Promise<void> {
  const { env, d } = run;
  const started = d.now();
  const material = await materialOf(run, open);
  const reader = await riskReader(env, d, attempts);
  const { reply } = await withClaudeKeys({ env, now: started }, keys, (apiKey) =>
    askReading(claudeClient(apiKey, d.fetch, CLAUDE_TIMEOUT_MS), {
      system: threadInstructions(GUIDE),
      question: threadQuestion(material),
      schema: THREAD_ANSWER_SCHEMA,
      tool: READ_TOOL,
      read: (path) => reader.file(path, open.sha),
      now: d.now,
      started,
    }),
  );
  const seen = seenOf(open.threads, material);
  const answers = apiThreadAnswers(
    reply,
    seen.map(({ thread }) => thread),
  );
  await keepAnswers(run, { sha: open.sha, seen, answers }, { by: "claude", model: reply.model });
}
