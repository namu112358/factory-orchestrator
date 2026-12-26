import * as v from "valibot";

import { positiveInt, record } from "../../flow/core/schema.ts";
import { SessionIdSchema } from "./session-id.ts";

/**
 * `POST /owner` の答え。セッションが、回の持ち主として、まだ外へ送ってよいか。
 * - current: そのセッションが取った回が、今の回のまま（終わりをまだ受けていない）
 * - stale: そのセッションは前に回を取ったが、その回はもう終わった（出し直した・終わりを受けた・人が止めた）
 * - unknown: そのセッションは回を取ったことが無い（自動で起動したものでないセッション）
 */
export type OwnerAnswer = "current" | "stale" | "unknown";

/**
 * sessionIds は、フックの入力の session_id と、あれば環境変数のもの（重なりは除く）。
 * run: 回ごとの札で聞くときの Issue と回（両方そろったときだけ）
 */
const OwnerInputSchema = v.pipe(
  record({
    session_id: SessionIdSchema,
    env_session_id: v.optional(SessionIdSchema),
    issue: v.optional(positiveInt),
    run: v.optional(positiveInt),
  }),
  v.transform(({ session_id: id, env_session_id: envId, issue, run }) => ({
    sessionIds: envId === undefined || envId === id ? [id] : [id, envId],
    ...(issue === undefined || run === undefined ? {} : { run: { issue, run } }),
  })),
);

export type OwnerInput = v.InferOutput<typeof OwnerInputSchema>;

export function parseOwnerInput(input: unknown): OwnerInput | null {
  const parsed = v.safeParse(OwnerInputSchema, input);
  return parsed.success ? parsed.output : null;
}

export function combineOwner(answers: readonly OwnerAnswer[]): OwnerAnswer {
  if (answers.includes("current")) return "current";
  return answers.includes("stale") ? "stale" : "unknown";
}
