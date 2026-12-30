import * as v from "valibot";

import { isAccountName } from "../../dispatch/core/account-name.ts";
import type { ResumeResult } from "../../flow/core/account-resume.ts";
import type { SnapshotRest } from "../../flow/core/issue-snapshot.ts";
import { record } from "../../flow/core/schema.ts";

const schema = record({
  repository: v.string(),
  account: v.pipe(v.string(), v.trim(), v.check(isAccountName), v.toLowerCase()),
});

export type ResumeAsk = v.InferOutput<typeof schema>;

export function parseResume(body: unknown): ResumeAsk | null {
  const read = v.safeParse(schema, body);
  return read.success ? read.output : null;
}

/**
 * 本人の休みのうち、画面に出すもの。登録し直して使わなくなったアカウントは、もう起動しないので、終わりを過ぎても
 * 休みの行が残る。ずっと「試している」と出さないよう、過ぎたら外す。
 * using: そのリポジトリで使っているアカウントの名前。登録した口が無い人は null で、環境の値の口で動く人か、登録を全部消した人かを
 * ここでは見分けられないので、控えの inUse で決める（前の版の控えには無いので、次の毎時の控えまでは出す）。
 * resting: 休みの最中か（false は、終わりを過ぎて試しているところ）
 */
export const restsOf = (
  rests: readonly SnapshotRest[],
  { owner, using, now }: { owner: string; using: ReadonlySet<string> | null; now: number },
): { account: string; until: number; resting: boolean }[] =>
  rests
    .filter((r) => r.owner === owner)
    .map((r) => ({ ...r, resting: r.until > now }))
    .filter((r) => r.resting || (using?.has(r.account) ?? r.inUse ?? true))
    .map(({ account, until, resting }) => ({ account, until, resting }));

/** 再開できなかった理由。null は、再開したか、もう休みでない */
export function resumeProblem(result: string): string | null {
  const read = result as ResumeResult;
  if (read === "resumed" || read === "not-resting") return null;
  if (read === "not-live") {
    return "このリポジトリは「running」でないので、再開できません。先に「running」にしてください";
  }
  return "再開できませんでした。本体の Worker から結果が届きません。時間をおいてやり直してください";
}
