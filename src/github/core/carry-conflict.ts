import type { Observed, ObservedPull } from "./observe.ts";

/**
 * GitHub が計算中で衝突を読めなかった見直しで、前の見直しが同じ頭の commit に衝突を読んでいれば、衝突のままとする。直しの待ちに
 * いた PR を、計算中だけを理由にレビュー待ち・Approve 待ちへ戻さない
 */
export function carryConflict(observed: Observed, knownConflictSha: string | null): Observed {
  const pull = observed.pull;
  if (pull?.state !== "open" || !pull.conflictPending) return observed;
  if (knownConflictSha === null || knownConflictSha !== pull.headSha) return observed;
  return { ...observed, pull: { ...pull, conflict: true } };
}

/** 次の見直しの carryConflict に渡す控え。計算中は、衝突が無くなったとは言えないので、前の控えを残す */
export function nextConflictSha(
  pull: ObservedPull | null,
  knownConflictSha: string | null,
): string | null {
  if (pull?.state !== "open") return null;
  if (pull.conflictPending) return knownConflictSha;
  return pull.conflict ? pull.headSha : null;
}
