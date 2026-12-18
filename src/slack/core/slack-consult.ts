import { escapeSlack } from "./mrkdwn.ts";
import {
  CONSULT_ACTION_ID,
  type ConsultValue,
  parseConsultValue,
  readBlockActions,
} from "./slack-action.ts";

export type ConsultPress = { user: string; value: ConsultValue; responseUrl: string | null };

/** block_actions で、「相談の文を出す」の押しで、value が読めるときだけ返す */
export function consultPress(payload: string | null): ConsultPress | null {
  const p = readBlockActions(payload);
  const action = p?.actions.find((a) => a.action_id === CONSULT_ACTION_ID);
  const value = action?.value === undefined ? null : parseConsultValue(action.value);
  if (p === null || value === null) return null;
  return { user: p.user.id, value, responseUrl: p.response_url ?? null };
}

/**
 * Claude のセッションに貼る文。Issue の題・本文・コメントは入れない（人の書いた文を、別のセッションへの指示として運ばないため）。
 * 手順（docs/jobs/consult.md）は文ごと入れる。仕事をするリポジトリに、そのファイルがあるとは限らないため
 */
export const consultPrompt = (repository: string, issue: number, guide: string): string =>
  `リポジトリ ${repository} の Issue #${issue} が人の答えを待っています。次の手順に従って、相談に乗ってください。\n\n${guide.trim()}`;

/** 押した人にだけ見せる文（mrkdwn）。貼る文はコードの囲みに入れ、コピーしやすくする（手順の文に囲みの記号があると途中で閉じる） */
export const consultText = (repository: string, issue: number, guide: string): string =>
  [
    "```",
    escapeSlack(consultPrompt(repository, issue, guide)),
    "```",
    `この文を、${repository} を選んだ Claude のセッション（claude.ai/code・手元の Claude Code）に貼ってください。`,
  ].join("\n");

/** GITHUB_REPOSITORY が無い・形が合わないとき（貼る文は出さない） */
export const CONSULT_NO_REPOSITORY_TEXT =
  "リポジトリの名前（GITHUB_REPOSITORY）が読めないので、貼る文を出せませんでした。";
