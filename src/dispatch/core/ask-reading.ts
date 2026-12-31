import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";

/** 判定する AI に、材料に無いファイルを読ませるときの上限と、渡してよいかの確かめ（Claude API の道具と、Routine の /ask/file で同じ） */

export const MAX_READS = 20;
/** 問いのたびに材料ごと送り直すので、読む回数より少なくする。最後の 1 回は道具を渡さずに答えさせる */
export const MAX_TURNS = 6;
export const MAX_FILE_CHARS = 100_000;
export const MAX_READ_CHARS = 300_000;
/** 1 つの答えの長さ（考えた分も入る） */
export const MAX_ANSWER_TOKENS = 16_000;

export const READ_TOOL_NAME = "read_file";

const ROOT_PATH = "リポジトリの根からのパス";

/** which: どの版のファイルか・what: 渡させるパスの形 */
export const readTool = (which: string, what = ROOT_PATH) => ({
  name: READ_TOOL_NAME,
  description: `${which}ファイルを 1 つ読む。読めるのは ${MAX_READS} 回・1 つ ${MAX_FILE_CHARS} 文字・合わせて ${MAX_READ_CHARS} 文字まで。道具を使える答えは ${MAX_TURNS - 1} 回までなので、読みたいファイルは 1 度にまとめて呼ぶ。`,
  strict: true,
  input_schema: {
    type: "object" as const,
    properties: { path: { type: "string", description: what } },
    required: ["path"],
    additionalProperties: false,
  },
});

/** Routine のセッションの読み方。「…の中身を読めます」に続ける。what: 渡させるパスの形 */
export const readingSteps = (
  what = ROOT_PATH,
): string => `（${MAX_READS} 回・1 つ ${MAX_FILE_CHARS} 文字・合わせて ${MAX_READ_CHARS} 文字まで）。${what}を、ファイルを書く道具で \`/tmp/ask/path.txt\` に書き、次を流します（パスをコマンドの文に書かない）。

\`\`\`bash
jq -n --slurpfile s /tmp/ask/start.json --rawfile path /tmp/ask/path.txt \\
  '{ask: $s[0].ask, path: ($path | rtrimstr("\\n"))}' |
  curl -sS -X POST "$(jq -r .file_url /tmp/ask/claim.json)" \\
    -H "X-Factory-Claim-Token: $(jq -r .claim_token /tmp/ask/start.json)" \\
    -H "Content-Type: application/json" --data-binary @- -o /tmp/ask/file.json -w "%{http_code}\\n"
jq -r '.content // empty' /tmp/ask/file.json > /tmp/ask/file.txt
jq -r '.problem // .error // empty' /tmp/ask/file.json
\`\`\`

中身は \`file.txt\` に入ります。200 のほかか、理由の文が出たら、読めていません（中身が空のファイルとは違う）。5xx なら 2 回まで流し直します。

`;

const readInput = record({ path: v.string() });

/** `.` と `..` は、リポジトリの中のファイルを指すとは限らない */
export function readPathOf(input: unknown): string | null {
  const parsed = v.safeParse(readInput, input);
  if (!parsed.success) return null;
  const parts = parsed.output.path.split("/");
  return parts.every((part) => !["", ".", ".."].includes(part)) ? parsed.output.path : null;
}

export type Spent = { reads: number; chars: number };

export const CHARS_SPENT = "読める文字数を使い切った";

/** 読んだ中身を渡してよければ null。渡せなければ、Claude に返す理由。file は、無ければ null・読めなければ undefined */
export function readProblem(file: string | null | undefined, spent: Spent): string | null {
  if (file === undefined) return "GitHub から読めなかった";
  if (file === null) return "その名前の、文字のファイルは無い";
  if (file.length > MAX_FILE_CHARS) return "ファイルが大きすぎて渡せない";
  return spent.chars + file.length > MAX_READ_CHARS ? CHARS_SPENT : null;
}
