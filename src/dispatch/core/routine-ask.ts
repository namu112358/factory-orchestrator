import * as v from "valibot";

import { limitMs, limitOf } from "../../flow/core/limits.ts";
import { record } from "../../flow/core/schema.ts";

/** 判定用の Routine への頼み（docs/design/routines.md の「判定用の Routine」） */

/** 足すときは、受け手を src/dispatch/ask-endpoints.ts に足す */
export type AskKind =
  | "pull-risk"
  | "issue-label"
  | "thread-judge"
  | "thread-review"
  | "thread-conclusion";

/** 起動してから答えを受けるまで。セッションの用意に分の単位でかかるので、API の判定（6 分余り）より長く取る */
export const ASK_DEADLINE_MS = limitMs("ask-deadline");

/** 指示の文は入れない（起動したセッションは、渡した中身を信頼できないデータとして扱う） */
export const askFireText = (ask: {
  id: string;
  repository: string;
  claimUrl: string;
  token: string;
}): string =>
  JSON.stringify({
    ask: ask.id,
    repository: ask.repository,
    claim_url: ask.claimUrl,
    claim_token: ask.token,
  });

const inputShape = record({
  ask: v.pipe(v.string(), v.uuid()),
  path: v.optional(v.unknown()),
  answer: v.optional(v.unknown()),
});

/** path・answer の形は、頼みの種類ごとに読む */
export function parseAskInput(raw: unknown): v.InferOutput<typeof inputShape> | null {
  const read = v.safeParse(inputShape, raw);
  return read.success ? read.output : null;
}

/** 代わりの Claude API のキーが無いときに、1 つの判定で起動する回数 */
export const MAX_ASK_FIRES = limitOf("ask-fires");

/** 起動の上限は 1 時間ごとに戻るので、2 度めは長く空ける */
export const refireSeconds = (fires: number): number => (fires <= 1 ? 10 * 60 : 60 * 60);

/** 手順の終わりの、答えを送る所。shape: 答えの JSON の形・limits: 形に添える決まり */
export const answerSteps = (shape: string, limits = ""): string => `

決めたら、答えを \`${shape}\` の形で、ファイルを書く道具で \`/tmp/ask/answer.json\` に書き、次を流します。

\`\`\`bash
jq -n --slurpfile s /tmp/ask/start.json --slurpfile a /tmp/ask/answer.json \\
  '{ask: $s[0].ask, answer: $a[0]}' |
  curl -sS -X POST "$(jq -r .done_url /tmp/ask/claim.json)" \\
    -H "X-Factory-Claim-Token: $(jq -r .claim_token /tmp/ask/start.json)" \\
    -H "Content-Type: application/json" --data-binary @- -w "%{http_code}\\n"
\`\`\`

200 なら終わりです。400 なら、答えの形${limits}を直して送り直します。5xx なら 2 回まで送り直します。ほかは、何もせずに終えます。`;
