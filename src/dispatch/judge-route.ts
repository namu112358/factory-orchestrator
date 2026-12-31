import { type AskOutcome, askByRoutine, askRoutines } from "./ask-routine.ts";
import type { Asked } from "./ask-store.ts";
import { ISSUE_LABEL_MAX_ATTEMPTS } from "./core/issue-label.ts";
import type { Deps } from "./deps.ts";
import { accountOf } from "./label-ask.ts";
import { type ClaudeKey, claudeKeysOf } from "./stored-claude-key.ts";

/** keys: 判定用の Routine では判定できないので、このキーで Claude API に聞く（空なら、どちらでも判定できない） */
type JudgeRoute = Exclude<AskOutcome, { kind: "unavailable" }> | { kind: "api"; keys: ClaudeKey[] };

/** スレッドの判定と、その見直しを、Routine にさせるか、Claude API に聞くかを決める。mayFire: Routine を起動してよいか */
export async function judgeRoute(
  env: Env,
  d: Deps,
  given: { asked: Asked; context: object; attempts: number; mayFire: () => Promise<boolean> },
): Promise<JudgeRoute> {
  const { mayFire, ...asking } = given;
  const keys = await claudeKeysOf(env, accountOf(env), d.now());
  // 受け直しを使い切ったら、待つと依頼が捨てられるので頼まない
  const fires = given.attempts < ISSUE_LABEL_MAX_ATTEMPTS && (await mayFire());
  const outcome = await askByRoutine(env, d, {
    ...asking,
    routines: fires ? await askRoutines(env) : [],
    // 月の上限などで使えそうにないキーは、控えに数えない（起動の 1 回の失敗で、判定が終わってしまう）
    fallback: keys.some(({ unsure }) => !unsure),
  });
  return outcome.kind === "unavailable" ? { kind: "api", keys } : outcome;
}
