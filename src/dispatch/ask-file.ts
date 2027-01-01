import { type Ask, type AskAt, takeRead } from "./ask-store.ts";
import {
  CHARS_SPENT,
  MAX_READ_CHARS,
  MAX_READS,
  readPathOf,
  readProblem,
} from "./core/ask-reading.ts";
import { riskReader } from "./pull-risk-read.ts";

/** given: セッションの送ったパス・ref: 読ませる版（Worker が決める）・patch: 中身でなく、その commit の差分を読ませる */
type Asked = { given: unknown; ref: string; patch?: true | undefined };

/** Routine のセッションに、材料に無いファイルを、上限の中で読ませる */
export async function readForRoutine(
  { env, d }: AskAt,
  ask: Ask,
  { given, ref, patch }: Asked,
): Promise<{ content: string } | { problem: string }> {
  const path = readPathOf({ path: given });
  if (path === null) return { problem: "パスの形が合わない" };
  const once = { column: "reads", amount: 1, limit: MAX_READS } as const;
  if (!(await takeRead(env, ask.id, once))) return { problem: "読める回数を使い切った" };
  const reader = await riskReader(env, d, 1);
  const content = await (patch ? reader.patch : reader.file)(path, ref).catch(() => undefined);
  const problem = readProblem(content, { reads: ask.reads, chars: ask.readChars });
  if (problem !== null) return { problem };
  const text = content ?? "";
  const taken = { column: "read_chars", amount: text.length, limit: MAX_READ_CHARS } as const;
  return (await takeRead(env, ask.id, taken)) ? { content: text } : { problem: CHARS_SPENT };
}
