import type { Assessment } from "../flow/core/assessment.ts";
import { askByRoutine, askRoutines } from "./ask-routine.ts";
import {
  hasEveryKind,
  ISSUE_LABEL_MAX_ATTEMPTS,
  labelRetryDelay,
  type OpenIssue,
} from "./core/issue-label.ts";
import type { RoutinePort } from "./core/port-shapes.ts";
import { chooseByClaude } from "./issue-label-claude.ts";
import { mayAskRoutine } from "./issue-label-routine.ts";
import { END, finish, readIssue, type Run, settle, type Step } from "./issue-label-run.ts";
import { accountOf } from "./label-ask.ts";
import { type ClaudeKey, claudeKeysOf } from "./stored-claude-key.ts";

type Judges = { routines: RoutinePort[]; keys: ClaudeKey[] };

/** before: 前の記録の結果。waiting なら、書いた人はもう確かめてある（聞き直して GitHub が答えないと、待っている答えを捨てる） */
const isTrusted = async (
  { env, d }: Run,
  before: string | null,
  json: unknown,
): Promise<boolean | null> => before === "waiting" || (await mayAskRoutine(env, d, json));

/** null: 書いた人の権限を聞けず、頼んでよいか分からない */
async function routinesFor(
  run: Run,
  { routines }: Judges,
  { before, json }: { before: string | null; json: unknown },
): Promise<RoutinePort[] | null> {
  // 受け直しを使い切ったら、待つと依頼が捨てられるので頼まない
  if (routines.length === 0 || run.attempts >= ISSUE_LABEL_MAX_ATTEMPTS) return [];
  const trusted = await isTrusted(run, before, json);
  if (trusted === null) return null;
  return trusted ? routines : [];
}

/** 控えになるキーがあるか。月の上限などで使えそうにないキーは数えない（1 回の失敗で、見立てが終わってしまう） */
const hasFallback = (keys: ClaudeKey[]): boolean => keys.some(({ unsure }) => !unsure);

/** 前に頼んだ見立ての途中かもしれないのに、代わりのキーも無いか。一時の失敗で終えずに、聞き直す */
const wouldDropAsked = ({ keys }: Judges, before: string | null): boolean =>
  before !== null && !hasFallback(keys);

/** 登録した Routine に頼み、駄目なら Claude API に聞く */
async function ask(
  run: Run,
  judges: Judges,
  given: { before: string | null; json: unknown; issue: OpenIssue },
): Promise<Step<Assessment>> {
  const { keys } = judges;
  const routines = await routinesFor(run, judges, given);
  if (routines === null && wouldDropAsked(judges, given.before))
    return {
      stop: { kind: "retry", delaySeconds: labelRetryDelay(run.attempts), httpStatus: null },
    };
  const outcome = await askByRoutine(run.env, run.d, {
    routines: routines ?? [],
    asked: { kind: "issue-label", subject: String(run.issue) },
    context: { issue: run.issue },
    attempts: run.attempts,
    fallback: hasFallback(keys),
  });
  if (outcome.kind === "elsewhere") return { stop: END };
  if (outcome.kind === "wait")
    return { stop: { ...outcome, kind: "retry", httpStatus: null, result: "waiting" } };
  return keys.length > 0
    ? chooseByClaude(run, keys, given.issue)
    : settle(run, { result: "no-key" }, { stop: END });
}

/** 受け直しの間に付ける要が無くなったら、前の記録（before）を終わりに書き換える */
async function decide(run: Run, judges: Judges, before: string | null): Promise<Step<Assessment>> {
  const read = await readIssue(run);
  if ("stop" in read) return read;
  const { issue, json } = read.value;
  if (issue !== null && !hasEveryKind(issue.labels))
    return ask(run, judges, { before, json, issue });
  return { stop: before === null ? END : await finish(run, "unchanged") };
}

/** 見立てを、使えるほう（判定用の Routine・Claude API のキー）で選ぶ。どちらも無ければ、何もしない */
export async function choose(run: Run, before: string | null): Promise<Step<Assessment>> {
  const { env, d } = run;
  const routines = await askRoutines(env);
  const keys = await claudeKeysOf(env, accountOf(env), d.now());
  if (routines.length + keys.length > 0) return decide(run, { routines, keys }, before);
  return { stop: before === null ? END : await finish(run, "no-key") };
}
