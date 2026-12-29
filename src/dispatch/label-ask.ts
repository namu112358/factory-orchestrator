import type Anthropic from "@anthropic-ai/sdk";

import { withInstructions } from "../flow/core/assess-guide.ts";
import type { Assessment } from "../flow/core/assessment.ts";
import { ASSESS_GUIDE } from "../flow/guides.ts";
import { readToken } from "../github/read-token.ts";
import { labelInstructionsOf } from "../repository/label-instructions.ts";
import {
  LABEL_ANSWER_SCHEMA,
  labelAnswer,
  labelInstructions,
  labelQuestion,
  type OpenIssue,
} from "./core/issue-label.ts";
import type { Deps } from "./deps.ts";
import { githubCall, writeClient, writeTokenFor } from "./github-call.ts";

/** Issue の見立てを Claude API に聞く部品（作られたときのラベル付けと、リファインメントの後の 2 つめの見立てが使う） */

/** 考えた分もここに入るので、答え（3 つのラベル）の長さより大きく取る */
const MAX_TOKENS = 16_000;

/**
 * 断られた問いは、API の側で別のモデルに回す（脆弱性の報告のような Issue で断られることがある）。
 * Haiku はこれを受けない
 */
const fallbacksFor = (model: string) =>
  model.startsWith("claude-haiku-")
    ? {}
    : { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const };

export const askLabels = (
  client: Anthropic,
  { model, guide, issue }: { model: string; guide: string; issue: OpenIssue },
) =>
  client.beta.messages.create({
    model,
    max_tokens: MAX_TOKENS,
    ...fallbacksFor(model),
    output_config: {
      effort: "medium",
      format: { type: "json_schema", schema: LABEL_ANSWER_SCHEMA },
    },
    system: labelInstructions(guide),
    messages: [{ role: "user", content: labelQuestion(issue) }],
  });

export type LabelReply = Awaited<ReturnType<typeof askLabels>>;

/** 断ったモデルが途中まで書いた文字は、`fallback` の前に残りうる。読むのは、最後に答えたモデルの分だけ */
function finalText(content: LabelReply["content"]): string {
  const last = content.slice(content.findLastIndex((block) => block.type === "fallback") + 1);
  return last.map((block) => (block.type === "text" ? block.text : "")).join("");
}

/** 途中で切れた・断られた・一覧の外の答えは null */
export const assessmentIn = (reply: LabelReply): Assessment | null =>
  reply.stop_reason === "end_turn" ? labelAnswer(finalText(reply.content)) : null;

export const usedBy = (reply: LabelReply) => ({
  model: reply.model,
  usage: { input: reply.usage.input_tokens, output: reply.usage.output_tokens },
});

/** 共通の基準に、このリポジトリの追加の指示を足したもの */
export const labelGuideOf = async (env: Env): Promise<string> =>
  withInstructions(ASSESS_GUIDE, await labelInstructionsOf(env));

/** 影では書くトークンを置いていないことがあるので、読むトークンで読む */
export async function readerOf(env: Env, d: Deps) {
  const token = (await readToken(env, d.fetch, d.now())) ?? (await writeTokenFor(env, d, "issue"));
  if (token === undefined) throw new Error("GitHub を読むトークンがありません");
  return writeClient(env, token, d);
}

/** 新しい順の Issue（PR も混ざる） */
export async function fetchRecentIssues(env: Env, d: Deps, count: number) {
  const { client, repo } = await readerOf(env, d);
  return githubCall(
    d,
    () =>
      client.request("GET /repos/{owner}/{repo}/issues", {
        ...repo,
        state: "all",
        per_page: count,
      }),
    1,
  );
}

export async function fetchIssue(env: Env, d: Deps, issue: number, attempts: number) {
  const { client, repo } = await readerOf(env, d);
  return githubCall(
    d,
    () =>
      client.request("GET /repos/{owner}/{repo}/issues/{issue_number}", {
        ...repo,
        issue_number: issue,
      }),
    attempts,
  );
}

/** キーを引くアカウント */
export const accountOf = (env: Env): string =>
  (env.GITHUB_REPOSITORY.split("/")[0] ?? "").toLowerCase();
