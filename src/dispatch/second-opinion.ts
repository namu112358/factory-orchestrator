import { isPaused, isShadow } from "../director/contract.ts";
import { type Assessment, heavierOf, sameAssessment } from "../flow/core/assessment.ts";
import { claudeClient, claudeErrorOf } from "./claude.ts";
import {
  claudeFailure,
  type LabelSettings,
  labelSettings,
  openIssueOf,
} from "./core/issue-label.ts";
import type { OpinionResult } from "./core/second-opinion.ts";
import type { Deps } from "./deps.ts";
import {
  accountOf,
  askLabels,
  assessmentIn,
  fetchIssue,
  labelGuideOf,
  type LabelReply,
  usedBy,
} from "./label-ask.ts";
import {
  noteOpinion,
  type Opinion,
  type OpinionAt,
  opinionBefore,
  takeOpinionCall,
} from "./second-opinion-store.ts";
import { claudeKeysOf, withClaudeKeys } from "./stored-claude-key.ts";

/** `/done` を呼んだセッションが待つ間に終える（Claude Code の Bash の既定の期限 120 秒に、GitHub を読む分を残す） */
const CLAUDE_TIMEOUT_MS = 60_000;
const POLL_MS = 1_000;
/** 聞いている途中の記録が古くなる（second-opinion-store.ts の CALLING_MS）まで待つ */
const MAX_POLLS = 75;

type Asking = {
  env: Env;
  d: Deps;
  at: OpinionAt;
  refined: Assessment;
  settings: LabelSettings;
  /** Claude API を呼ぶ回数を取ったか */
  taken: boolean;
};

function opinionIn({ reply, keyTail }: { reply: LabelReply; keyTail: string }): Opinion {
  const used = { ...usedBy(reply), keyTail };
  const opinion = assessmentIn(reply);
  return opinion === null
    ? { result: "unusable", ...used }
    : { result: "agreed", opinion, ...used };
}

/** 待っているセッションがあるので、受け直さない */
function failed(error: unknown): Opinion {
  const failure = claudeErrorOf(error);
  const result = claudeFailure(failure);
  const known: readonly string[] = [
    "bad-key",
    "billing",
    "spend-limit",
    "rejected",
  ] satisfies OpinionResult[];
  return {
    result: known.includes(result) ? (result as OpinionResult) : "unreachable",
    httpStatus: failure.status,
  };
}

/** 重なった `/done` が決めた見立て。先に確定すると、記録と、確定した見立てが食い違うので、答えを待つ。無ければ null */
async function decidedBefore({ env, d, at, refined }: Asking): Promise<Assessment | null> {
  let before = await opinionBefore(env, at);
  if (!before.asking) return before.adopted;
  for (let polls = 0; before.asking && polls < MAX_POLLS; polls += 1) {
    await scheduler.wait(POLL_MS);
    before = await opinionBefore(env, { ...at, now: d.now() });
  }
  if (before.adopted !== null) return before.adopted;
  // 聞いていたほうが途中で落ちた。ここから聞き直すと、待っているセッションの期限を過ぎる
  const now = { ...at, now: d.now() };
  const given = { result: "unreachable", taken: false } as const;
  await noteOpinion(env, now, { refined, adopted: refined }, given);
  return (await opinionBefore(env, now)).adopted ?? refined;
}

async function ask(asking: Asking): Promise<Opinion> {
  const { env, d, at, refined, settings } = asking;
  const keys = await claudeKeysOf(env, accountOf(env), at.now);
  if (keys.length === 0) return { result: "no-key" };
  const { body, status } = await fetchIssue(env, d, at.issue, 1);
  const issue = openIssueOf(body);
  if (issue === null)
    return { result: status === 200 ? "not-open" : "unreachable", httpStatus: status };
  const guide = await labelGuideOf(env);
  const { model, dailyLimit } = settings;
  asking.taken = await takeOpinionCall(env, { ...at, now: d.now() }, { refined, dailyLimit });
  if (asking.taken) {
    // 何本のキーを試しても、合わせて 60 秒で終える
    const deadline = d.now() + CLAUDE_TIMEOUT_MS;
    return withClaudeKeys({ env, now: at.now }, keys, (apiKey) =>
      askLabels(claudeClient(apiKey, d.fetch, Math.max(deadline - d.now(), 1)), {
        model,
        guide,
        issue,
      }),
    ).then(opinionIn, failed);
  }
  const other = await opinionBefore(env, at);
  return { result: other.asking || other.adopted !== null ? "calling" : "over-limit" };
}

async function askSafely(asking: Asking): Promise<Opinion> {
  if (isPaused(asking.env.DIRECTOR_MODE)) return { result: "paused" };
  try {
    return await ask(asking);
  } catch (error) {
    console.error("2 つめの見立てを取れませんでした", asking.at.issue, error);
    return { result: "unreachable" };
  }
}

/** 記録を残せなくても、重いほうは採る。重なった `/done` の記録があって書かなかったら false */
async function noteSafely(noting: Promise<boolean>, issue: number): Promise<boolean> {
  try {
    return await noting;
  } catch (error) {
    console.error("2 つめの見立ての記録を D1 に残せませんでした", issue, error);
    return true;
  }
}

/** 重いほうを採るか。「記録だけ」のリポジトリでは、食い違いを残すだけにする */
function settle(asking: Asking, given: Opinion): { adopted: Assessment; given: Opinion } {
  const { refined, settings, env } = asking;
  if (given.opinion === undefined) return { adopted: refined, given };
  const heavier = heavierOf(refined, given.opinion);
  if (sameAssessment(heavier, refined)) return { adopted: refined, given };
  return settings.write && !isShadow(env.DIRECTOR_MODE)
    ? { adopted: heavier, given: { ...given, result: "raised" } }
    : { adopted: refined, given: { ...given, result: "ignored" } };
}

/**
 * リファインメントの回の見立てを確定する前に、ラベル付けの AI にも、整えた後の本文を見立てさせ、食い違えば重いほうを返す
 * （docs/design/worker.md の「リファインメントの後の 2 つめの見立て」）。取れなくても、記録を残せなくても、回の終わりは落とさない
 */
export async function withSecondOpinion(
  env: Env,
  d: Deps,
  { issue, run }: { issue: number; run: number },
  refined: Assessment,
): Promise<Assessment> {
  const settings = labelSettings(env as unknown as Record<string, unknown>);
  const at = { issue, run, now: d.now() };
  const asking: Asking = { env, d, at, refined, settings, taken: false };
  try {
    const before = await decidedBefore(asking);
    if (before !== null) return before;
    const answer = await askSafely(asking);
    const { adopted, given } = settle(asking, answer);
    const noted =
      answer.result !== "calling" &&
      (await noteSafely(
        noteOpinion(env, at, { refined, adopted }, { ...given, taken: asking.taken }),
        issue,
      ));
    return noted ? adopted : ((await decidedBefore(asking)) ?? refined);
  } catch (error) {
    console.error("2 つめの見立てを合わせられませんでした", issue, error);
    return refined;
  }
}
