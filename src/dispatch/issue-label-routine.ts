import * as v from "valibot";

import { positiveInt, record } from "../flow/core/schema.ts";
import { fetchWriter } from "../github/writer.ts";
import { Unanswered } from "./app-github.ts";
import type { AskHandler } from "./ask-store.ts";
import {
  assessmentOf,
  hasEveryKind,
  issueAuthorOf,
  labelList,
  labelMaterial,
  labelRoutineGuide,
  labelSettings,
  openIssueOf,
} from "./core/issue-label.ts";
import type { Deps } from "./deps.ts";
import { CALL_TIMEOUT_MS } from "./github-call.ts";
import { apply, type Run, settle } from "./issue-label-run.ts";
import { fetchIssue, labelGuideOf } from "./label-ask.ts";

/** Issue の見立てを、判定用の Routine のセッションにさせる所。基準・材料・答えの確かめは、Claude API に聞くとき（issue-label-claude.ts）と同じ */

const askedShape = record({ issue: positiveInt });

/**
 * Routine を起動してよい人が書いた Issue か。公開のリポジトリではだれでも Issue を作れ、起動の回数の上限と契約の枠を使い切られると、
 * 実装まで止まるので、書き込みの権限のある人だけにする。null は、権限を聞けなかった（このときも起動しない）
 */
export async function mayAskRoutine(env: Env, d: Deps, json: unknown): Promise<boolean | null> {
  const { trusted, login } = issueAuthorOf(json);
  if (trusted || login === null) return trusted;
  const options = { timeoutMs: CALL_TIMEOUT_MS };
  return await fetchWriter(env, login, d.fetch as typeof fetch, options);
}

/** 答えは残してあるので、ここで付けられなくても、期限に受け直したキューの依頼が付ける */
async function applySafely(run: Run, chosen: Parameters<typeof apply>[1]): Promise<void> {
  try {
    await apply(run, chosen);
  } catch (error) {
    console.error("Routine の選んだラベルを付けられませんでした", run.issue, error);
  }
}

export const labelAsk: AskHandler = {
  claim: async ({ env, d }, ask) => {
    const { issue: number } = v.parse(askedShape, ask.context);
    const { verdict, body } = await fetchIssue(env, d, number, 1);
    if (verdict.kind !== "ok") throw new Unanswered(verdict);
    const issue = openIssueOf(body);
    if (issue === null || hasEveryKind(issue.labels)) return null;
    return {
      guide: labelRoutineGuide(await labelGuideOf(env)),
      material: labelMaterial(issue),
      context: { issue: number },
    };
  },
  file: () => Promise.resolve({ problem: "この判定で読めるファイルは無い" }),
  answer: async ({ env, d }, ask, given) => {
    const chosen = assessmentOf(given);
    if (chosen === null) return false;
    const { issue } = v.parse(askedShape, ask.context);
    const settings = labelSettings(env as unknown as Record<string, unknown>);
    const run: Run = { env, d, issue, attempts: 1, settings };
    const asked = { result: "chosen", labels: labelList(chosen), source: "routine" } as const;
    const step = await settle(run, asked, { value: chosen });
    if ("value" in step) await applySafely(run, step.value);
    return true;
  },
};
