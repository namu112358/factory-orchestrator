/**
 * 分けた PR の残りを、人に聞かずに続けてよいか（src/director/plan-continue.ts が決める）。go: マージされた PR の後を続ける・
 * hold: 続けると決めた後、まだ 1 回も起動しないうちに、人を待つ場合に当たるようになった
 */
export type Resume = "go" | "hold" | null;

/** 仕事のまとまりを閉じる。continued: 分けた PR の残りを続けるために、next:implement を残したまま閉じる */
export type Close = { type: "close"; issue: number; continued?: true };

/**
 * 残した合図は、次の見直しで新しいまとまりとして読む。まとまりには閉じた時刻より後の回だけを数えるので、同じ見直しでは起動しない
 */
export const continuedPhase = (issue: number, now: number) => ({
  phase: "implement-wait" as const,
  ledger: [{ type: "close" as const, issue, continued: true as const }],
  nextAt: now + 1,
});

export const resumes = (actions: readonly { type: string; continued?: true }[]): boolean =>
  actions.some((a) => a.continued === true);

/** 続けると決めたものを、起動する前に止める人待ち */
export function heldResume<P extends object>(next: {
  resume: Resume | undefined;
  raise: (reason: "pr-merged", run: null, sha: string | null) => P | null;
  obs: { pull: { headSha: string } | null };
}): (P & { stake: "merged" }) | null {
  if (next.resume !== "hold") return null;
  const held = next.raise("pr-merged", null, next.obs.pull?.headSha ?? null);
  return held && { ...held, stake: "merged" };
}
