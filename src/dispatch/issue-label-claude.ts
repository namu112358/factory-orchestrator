import type { Assessment } from "../flow/core/assessment.ts";
import { claudeClient, claudeErrorOf } from "./claude.ts";
import { claudeFailure, labelList, labelRetryDelay, type OpenIssue } from "./core/issue-label.ts";
import { chosenBefore, END, type Run, settle, type Step } from "./issue-label-run.ts";
import { addUsage, takeCall } from "./issue-label-store.ts";
import { askLabels, assessmentIn, labelGuideOf, type LabelReply, usedBy } from "./label-ask.ts";
import { type ClaudeKey, withClaudeKeys } from "./stored-claude-key.ts";

/** Issue の見立てを、登録したキーで Claude API に聞く所 */

const CLAUDE_TIMEOUT_MS = 120_000;

/** 使える答えなら、選んだものを残してから返す（GitHub に書けずに受け直しても、もう一度は聞かない） */
async function keepAnswer(
  run: Run,
  { reply: answer, keyTail }: { reply: LabelReply; keyTail: string },
): Promise<Step<Assessment>> {
  const { model, usage } = usedBy(answer);
  await addUsage(run.env, run.issue, usage);
  const used = { model, keyTail };
  const chosen = assessmentIn(answer);
  if (chosen !== null) {
    const asked = {
      result: "chosen",
      labels: labelList(chosen),
      source: "claude",
      ...used,
    } as const;
    return settle(run, asked, { value: chosen });
  }
  console.error("Claude API の答えを使えません", run.issue, answer.stop_reason);
  // 形が合わなかっただけなら、聞き直すと通ることがある
  const again = answer.stop_reason === "schema_enforcement_failed";
  return settle(
    run,
    { result: again ? "retry" : "unusable", ...used },
    {
      stop: again
        ? { kind: "retry", delaySeconds: labelRetryDelay(run.attempts), httpStatus: null }
        : END,
    },
  );
}

export async function chooseByClaude(
  run: Run,
  keys: ClaudeKey[],
  issue: OpenIssue,
): Promise<Step<Assessment>> {
  const { env, d, settings } = run;
  // 読めなかった回を、呼んだ回数に数えない
  const guide = await labelGuideOf(env);
  if (!(await takeCall(env, { issue: run.issue, now: d.now() }, settings.model)))
    return chosenBefore(run);
  let answer: { reply: LabelReply; keyTail: string };
  try {
    answer = await withClaudeKeys({ env, now: d.now() }, keys, (apiKey) =>
      askLabels(claudeClient(apiKey, d.fetch, CLAUDE_TIMEOUT_MS), {
        model: settings.model,
        guide,
        issue,
      }),
    );
  } catch (error) {
    const failure = claudeErrorOf(error);
    const { status } = failure;
    const result = claudeFailure(failure);
    // 誤りの文は、問いの中身を含みうるので出さない
    console.error("Claude API を呼べませんでした", run.issue, status, result);
    if (result !== "retry") return settle(run, { result, httpStatus: status }, { stop: END });
    const delaySeconds = labelRetryDelay(run.attempts, failure.retryAfter);
    return { stop: { kind: "retry", delaySeconds, httpStatus: status } };
  }
  return keepAnswer(run, answer);
}
