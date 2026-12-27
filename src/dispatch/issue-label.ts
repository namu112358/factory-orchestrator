import type Anthropic from "@anthropic-ai/sdk";

import { isPaused, isShadow } from "../director/contract.ts";
import { withInstructions } from "../flow/core/assess-guide.ts";
import type { Assessment } from "../flow/core/assessment.ts";
import { ASSESS_GUIDE } from "../flow/guides.ts";
import { isIssueLabelRequest } from "../github/core/issue-label-request.ts";
import { readToken } from "../github/read-token.ts";
import { labelInstructionsOf } from "../repository/label-instructions.ts";
import { claudeClient, claudeRetryAfter, claudeStatus } from "./claude.ts";
import {
  claudeFailure,
  hasEveryKind,
  isFinished,
  ISSUE_LABEL_MAX_ATTEMPTS,
  LABEL_ANSWER_SCHEMA,
  labelAnswer,
  labelInstructions,
  labelList,
  labelQuestion,
  labelRetryDelay,
  type LabelRunResult,
  type LabelSettings,
  labelSettings,
  labelsToAdd,
  type OpenIssue,
  openIssueOf,
  storedAnswer,
} from "./core/issue-label.ts";
import { defaultDeps, type Deps } from "./deps.ts";
import { githubCall, writeClient, writeTokenFor } from "./github-call.ts";
import { noteLabelRun, readLabelRun, takeCall } from "./issue-label-store.ts";
import { claudeKeyOf } from "./stored-claude-key.ts";
import { REPOSITORY } from "./write.ts";

const CLAUDE_TIMEOUT_MS = 120_000;
/** 考えた分もここに入るので、答え（3 つのラベル）の長さより大きく取る */
const MAX_TOKENS = 16_000;

type Run = { env: Env; d: Deps; issue: number; attempts: number; settings: LabelSettings };

type Stop = { kind: "end" } | { kind: "retry"; delaySeconds: number; httpStatus: number | null };
type Step<T> = { value: T } | { stop: Stop };

const END: Stop = { kind: "end" };

const note = (run: Run, given: Parameters<typeof noteLabelRun>[2]): Promise<void> =>
  noteLabelRun(run.env, { issue: run.issue, now: run.d.now() }, given);

async function finish(
  run: Run,
  result: LabelRunResult,
  httpStatus: number | null = null,
): Promise<Stop> {
  await note(run, { result, httpStatus });
  return END;
}

/** 上限・サーバーの誤りは受け直し、ほかの失敗（消えた Issue・権限の不足）は、受け直しても同じなのであきらめる */
async function githubStop(
  run: Run,
  { verdict, status }: Awaited<ReturnType<typeof githubCall>>,
): Promise<Stop | null> {
  if (verdict.kind === "ok") return null;
  if (verdict.kind === "retry") return { ...verdict, httpStatus: status };
  return await finish(run, "gave-up", status);
}

/** 影では書くトークンを置いていないことがあるので、読むトークンで読む */
async function readIssue(run: Run): Promise<Step<OpenIssue | null>> {
  const { env, d } = run;
  const token = (await readToken(env, d.fetch, d.now())) ?? (await writeTokenFor(env, d, "issue"));
  if (token === undefined) throw new Error("GitHub を読むトークンがありません");
  const { client, repo } = writeClient(env, token, d);
  const call = await githubCall(
    d,
    () =>
      client.request("GET /repos/{owner}/{repo}/issues/{issue_number}", {
        ...repo,
        issue_number: run.issue,
      }),
    run.attempts,
  );
  const stop = await githubStop(run, call);
  return stop === null ? { value: openIssueOf(call.body) } : { stop };
}

/**
 * 断られた問いは、API の側で別のモデルに回す（脆弱性の報告のような Issue で断られることがある）。
 * Haiku はこれを受けない
 */
const fallbacksFor = (model: string) =>
  model.startsWith("claude-haiku-")
    ? {}
    : { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const };

const ask = (client: Anthropic, model: string, guide: string, issue: OpenIssue) =>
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

type Answer = Awaited<ReturnType<typeof ask>>;

/** 断ったモデルが途中まで書いた文字は、`fallback` の前に残りうる。読むのは、最後に答えたモデルの分だけ */
function finalText(content: Answer["content"]): string {
  const last = content.slice(content.findLastIndex((block) => block.type === "fallback") + 1);
  return last.map((block) => (block.type === "text" ? block.text : "")).join("");
}

/** 使える答えなら、選んだものを残してから返す（GitHub に書けずに受け直しても、もう一度は聞かない） */
async function keepAnswer(run: Run, answer: Answer): Promise<Step<Assessment>> {
  const used = {
    model: answer.model,
    usage: { input: answer.usage.input_tokens, output: answer.usage.output_tokens },
  };
  const chosen = answer.stop_reason === "end_turn" ? labelAnswer(finalText(answer.content)) : null;
  if (chosen !== null) {
    await note(run, { result: "chosen", labels: labelList(chosen), ...used });
    return { value: chosen };
  }
  console.error("Claude API の答えを使えません", run.issue, answer.stop_reason);
  // 形が合わなかっただけなら、聞き直すと通ることがある
  const again = answer.stop_reason === "schema_enforcement_failed";
  await note(run, { result: again ? "retry" : "unusable", ...used });
  return {
    stop: again
      ? { kind: "retry", delaySeconds: labelRetryDelay(run.attempts), httpStatus: null }
      : END,
  };
}

async function choose(run: Run, apiKey: string, issue: OpenIssue): Promise<Step<Assessment>> {
  const { env, d, settings } = run;
  // 読めなかった回を、呼んだ回数に数えない
  const guide = withInstructions(ASSESS_GUIDE, await labelInstructionsOf(env));
  if (!(await takeCall(env, { issue: run.issue, now: d.now() }, settings))) {
    console.warn("Issue のラベル付けの、24 時間の上限に達しました", run.issue);
    return { stop: await finish(run, "over-limit") };
  }
  let answer: Answer;
  try {
    answer = await ask(
      claudeClient(apiKey, d.fetch, CLAUDE_TIMEOUT_MS),
      settings.model,
      guide,
      issue,
    );
  } catch (error) {
    const status = claudeStatus(error);
    const result = claudeFailure(status);
    // 誤りの文は、問いの中身を含みうるので出さない
    console.error("Claude API を呼べませんでした", run.issue, status, result);
    if (result !== "retry") return { stop: await finish(run, result, status) };
    const delaySeconds = labelRetryDelay(run.attempts, claudeRetryAfter(error));
    return { stop: { kind: "retry", delaySeconds, httpStatus: status } };
  }
  return keepAnswer(run, answer);
}

async function addLabels(run: Run, labels: string[]): Promise<Stop> {
  const { env, d } = run;
  const token = await writeTokenFor(env, d, "issue");
  if (token === undefined) throw new Error("GitHub に書くトークンがありません");
  const { client, repo } = writeClient(env, token, d);
  const call = await githubCall(
    d,
    () =>
      client.request("POST /repos/{owner}/{repo}/issues/{issue_number}/labels", {
        ...repo,
        issue_number: run.issue,
        labels,
      }),
    run.attempts,
  );
  const stop = await githubStop(run, call);
  if (stop !== null) return stop;
  await note(run, { result: "written", added: labels });
  return END;
}

/** 聞いている間に人やリファインメントの回が付けていることがあるので、書く直前にもう一度読み、無い種類だけに付ける */
async function apply(run: Run, chosen: Assessment): Promise<Stop> {
  if (!run.settings.write || isShadow(run.env.DIRECTOR_MODE)) return finish(run, "recorded");
  const now = await readIssue(run);
  if ("stop" in now) return now.stop;
  // 聞いている間に閉じた
  if (now.value === null) return finish(run, "recorded");
  const labels = labelsToAdd(chosen, now.value.labels);
  return labels.length === 0 ? finish(run, "unchanged") : addLabels(run, labels);
}

/** 受け直しの間に付ける要が無くなったら、前の「受け直し中」の記録（started）を終わりに書き換える */
async function decide(run: Run, apiKey: string, started: boolean): Promise<Step<Assessment>> {
  const issue = await readIssue(run);
  if ("stop" in issue) return issue;
  if (issue.value === null || hasEveryKind(issue.value.labels)) {
    return { stop: started ? await finish(run, "unchanged") : END };
  }
  return choose(run, apiKey, issue.value);
}

const accountOf = (env: Env): string => (env.GITHUB_REPOSITORY.split("/")[0] ?? "").toLowerCase();

async function labelIssue(run: Run): Promise<Stop> {
  const before = await readLabelRun(run.env, run.issue);
  if (before !== null && isFinished(before.result)) return END;
  const apiKey = await claudeKeyOf(run.env, accountOf(run.env));
  if (apiKey === null) return END;
  const kept = storedAnswer(before?.labels ?? "");
  const chosen = kept === null ? await decide(run, apiKey, before !== null) : { value: kept };
  return "stop" in chosen ? chosen.stop : apply(run, chosen.value);
}

/** 記録を書けなくても、受け直すかどうかは変えない */
async function noteSafely(run: Run, result: LabelRunResult, httpStatus: number | null) {
  try {
    await note(run, { result, httpStatus });
  } catch (error) {
    console.error("Issue のラベル付けの記録を D1 に書けませんでした", run.issue, error);
  }
}

async function handleOne(message: Message<unknown>, run: Run): Promise<void> {
  let stop: Stop;
  try {
    stop = await labelIssue(run);
  } catch (error) {
    console.error("Issue にラベルを付けられませんでした", run.issue, error);
    stop = { kind: "retry", delaySeconds: labelRetryDelay(run.attempts), httpStatus: null };
  }
  if (stop.kind === "end") {
    message.ack();
    return;
  }
  const gaveUp = run.attempts >= ISSUE_LABEL_MAX_ATTEMPTS;
  await noteSafely(run, gaveUp ? "gave-up" : "retry", stop.httpStatus);
  if (gaveUp) {
    console.error("Issue のラベル付けをあきらめました", run.issue);
    message.ack();
    return;
  }
  message.retry({ delaySeconds: stop.delaySeconds });
}

/**
 * 作られた Issue に、見立てのラベル（危険度・手間・優先度）を Claude API で選んで付ける（docs/design/worker.md）。
 * 付けるのは仮の見立てで、確定はリファインメントの回がする。オーケストレーターのラベルの写し（`LabelSync`）では送らない
 * （見立てのラベルを含む写しは、確定を書いたものとして数えられる。src/flow/core/assessment.ts の wroteAssessment）。
 * キーを登録していないアカウント・止め札では何もしない。影では、選んだものを記録するだけ
 */
export async function handleIssueLabelBatch(
  batch: MessageBatch<unknown>,
  env: Env,
  deps: Partial<Deps> = {},
): Promise<void> {
  const d = { ...defaultDeps(), ...deps };
  const settings = labelSettings(env as unknown as Record<string, unknown>);
  for (const message of batch.messages) {
    const body = message.body;
    if (!isIssueLabelRequest(body)) {
      console.error("Issue のラベル付けの頼みの形が合いません", message.id);
      message.ack();
    } else if (isPaused(env.DIRECTOR_MODE) || !REPOSITORY.test(env.GITHUB_REPOSITORY)) {
      message.ack();
    } else {
      await handleOne(message, { env, d, issue: body.issue, attempts: message.attempts, settings });
    }
  }
}
