import { hasSignal, humanHeld, labelFlags } from "../../flow/core/labels.ts";
import { autoRefinable } from "../../flow/core/triage.ts";

/**
 * 開いた PR の一覧を読むか。読んだ答えで変わるのは「オーケストレーターがまだ実装していない Issue に、新しく整え・調査・実装を起動するか」だけなので、
 * 開いた Issue に枝の形の開いた PR が無く（あれば、もう起動しない）、next:human が無いときで、次のどれかのときだけ読む。
 * - want が any: このまとまりに AI の回がもうある（整えの後の実装・答えの後の整えの出し直しは、合図のラベルが GitHub に無くても
 *   起動するため）
 * - 人待ちのラベルが無く、合図（labels.ts の hasSignal）があるか、自動で拾いうる（autoPick: 自動で拾う設定で、まだ AI の回が無い）
 */
export function needsLinkedRead(
  issue: { open: boolean; labels: readonly string[] } | null,
  pull: { state: string } | null,
  want: "signal" | "any",
  autoPick: boolean,
): boolean {
  if (!issue?.open) return false;
  if (pull?.state === "open") return false;
  if (labelFlags(issue.labels).human) return false;
  // 答えのコメントで人待ちが解ける見直しは、state:needs-* が付いたまま起動するので、AI の回があれば人待ちのラベルでも読む
  return want === "any" || signalled(issue.labels, autoPick);
}

function signalled(labels: readonly string[], autoPick: boolean): boolean {
  const f = labelFlags(labels);
  if (humanHeld(f)) return false;
  return hasSignal(f) || (autoPick && autoRefinable(labels));
}
