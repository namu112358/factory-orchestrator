/**
 * POST /trial: 管理画面で入力した指示とモデルを、過去の Issue で試す（docs/design/console.md の「過去の Issue で試す」）。
 * 何を試すかは、管理画面の Worker が D1 に置いた頼みから読み、要求からは受けない。結果も D1 に置き、答えには入れない
 */
import * as v from "valibot";

import { isPaused } from "../director/contract.ts";
import { withInstructions } from "../flow/core/assess-guide.ts";
import { TRIAL_START_MS, type TrialAnswers, type TrialResult } from "../flow/core/label-trial.ts";
import { record } from "../flow/core/schema.ts";
import { ASSESS_GUIDE } from "../flow/guides.ts";
import { rejectJson } from "../ingest/rejection.ts";
import { repositoryOf } from "../repository/repository.ts";
import { claudeClient, claudeErrorOf } from "./claude.ts";
import { assessedOf, type LabeledIssue, labeledIssues, labelList } from "./core/issue-label.ts";
import { defaultDeps, type Deps } from "./deps.ts";
import { accountOf, askLabels, assessmentIn, fetchRecentIssues } from "./label-ask.ts";
import { type ClaudeKey, claudeKeysOf, withClaudeKeys } from "./stored-claude-key.ts";

const ISSUES = 5;
/** ラベルのそろった Issue を探す範囲（PR も混ざる） */
const SEARCHED = 100;
const CLAUDE_TIMEOUT_MS = 60_000;

const requestSchema = record({ id: v.pipe(v.string(), v.uuid()) });

type Trial = { id: string; instructions: string; models: string[] };
type Outcome = { result: TrialResult; answers?: TrialAnswers };

/** 頼みは 1 度だけ受ける。知らない・もう受けた・古い頼みは null */
async function takeTrial(env: Env, id: string, now: number): Promise<Trial | null> {
  const row = await env.DB.prepare(
    `UPDATE label_trials SET result = 'running'
     WHERE id = ? AND repository = ? AND result = 'queued' AND created_at > ?
     RETURNING instructions, models`,
  )
    .bind(id, repositoryOf(env).toLowerCase(), now - TRIAL_START_MS)
    .first<{ instructions: string; models: string }>();
  return row === null
    ? null
    : { id, instructions: row.instructions, models: row.models.split(",") };
}

type Asking = { env: Env; d: Deps; keys: ClaudeKey[]; guide: string };

async function choose(
  { env, d, keys, guide }: Asking,
  model: string,
  issue: LabeledIssue,
): Promise<string | null> {
  try {
    // 前に付いたラベルを渡さず、作られたときと同じに見立てさせる
    const given = { ...issue, labels: [] };
    const { reply } = await withClaudeKeys({ env, now: d.now() }, keys, (apiKey) =>
      askLabels(claudeClient(apiKey, d.fetch, CLAUDE_TIMEOUT_MS), { model, guide, issue: given }),
    );
    const chosen = assessmentIn(reply);
    return chosen === null ? null : labelList(chosen);
  } catch (error) {
    // 誤りの文は、問いの中身を含みうるので出さない
    console.error("試しの見立てを取れませんでした", issue.number, claudeErrorOf(error).status);
    return null;
  }
}

async function compare(asking: Asking, models: readonly string[]): Promise<Outcome> {
  const { body, status } = await fetchRecentIssues(asking.env, asking.d, SEARCHED);
  if (status !== 200) return { result: "unreachable" };
  const issues = labeledIssues(body).slice(0, ISSUES);
  if (issues.length === 0) return { result: "no-issues" };
  const answers = await Promise.all(
    issues.map(async (issue) => ({
      issue: issue.number,
      title: issue.title,
      current: assessedOf(issue.labels),
      chosen: await Promise.all(models.map((model) => choose(asking, model, issue))),
    })),
  );
  return { result: "done", answers };
}

async function run(env: Env, d: Deps, trial: Trial): Promise<Outcome> {
  if (isPaused(env.DIRECTOR_MODE)) return { result: "paused" };
  const keys = await claudeKeysOf(env, accountOf(env), d.now());
  if (keys.length === 0) return { result: "no-key" };
  const guide = withInstructions(ASSESS_GUIDE, trial.instructions);
  return compare({ env, d, keys, guide }, trial.models);
}

async function runSafely(env: Env, d: Deps, trial: Trial): Promise<Outcome> {
  try {
    return await run(env, d, trial);
  } catch (error) {
    console.error("過去の Issue で試せませんでした", error);
    return { result: "unreachable" };
  }
}

export async function handleLabelTrial(
  request: Request,
  env: Env,
  d: Deps = defaultDeps(),
): Promise<Response> {
  const read = v.safeParse(requestSchema, await request.json().catch(() => null));
  if (!read.success) return rejectJson("本文の形が合いません", 400, "bad-shape");
  const trial = await takeTrial(env, read.output.id, d.now());
  if (trial === null) return rejectJson("見つかりません", 404, "not-found");
  const { result, answers } = await runSafely(env, d, trial);
  await env.DB.prepare("UPDATE label_trials SET result = ?, answers = ? WHERE id = ?")
    .bind(result, answers === undefined ? null : JSON.stringify(answers), trial.id)
    .run();
  return Response.json({ finished: true });
}
