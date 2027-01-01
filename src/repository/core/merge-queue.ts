/**
 * マージの列を担うツールの読み方。列のチェックの題（`output.title`）を、判定が使う「落ちた・外れた・どちらでもない」に直す。
 * ツールごとの名前と題はここだけに置く（ほかのツールを足すときも、MERGIFY と同じ形の値を足す）
 */
import * as v from "valibot";

import { envValue } from "../../flow/core/schema.ts";

/** 題は、どれかで始まれば当たる（ツールが後ろに経緯を足すことがある） */
export type MergeQueue = {
  /** PR の頭の commit に付く、列のチェックの名前 */
  check: string;
  /** 列のテストで落ちて外れた */
  failedTitles: readonly string[];
  /** ほかの理由で外れ、頭の commit が替わるまで戻らない。人が外した・条件が外れたは入れない（人の意図・直しの流れ） */
  leftTitles: readonly string[];
};

/** 時間切れの題は、列の試しの CI が長引いたときに出て、頭の commit が合格のまま止まった（PR #464） */
export const MERGIFY: MergeQueue = {
  check: "Mergify Merge Queue",
  failedTitles: ["Dequeued — checks failed"],
  leftTitles: ["Dequeued — checks timeout"],
};

const NO_QUEUE = "none";

/** null は、マージの列を使わない */
export function mergeQueueOf(
  check: string | undefined,
  failedTitles: readonly string[],
): MergeQueue | null {
  const name = envValue(v.string(), check) ?? MERGIFY.check;
  if (name === NO_QUEUE) return null;
  return {
    check: name,
    failedTitles: failedTitles.length > 0 ? failedTitles : MERGIFY.failedTitles,
    leftTitles: MERGIFY.leftTitles,
  };
}

/**
 * Trunk の列に入れてよいリポジトリか。Trunk は PR に列のチェックを付けないので、列のチェックを読まない設定（none）で見分ける。
 * 既定は Mergify の列なので、2 つの列に同じ PR を入れない
 */
export const mayUseTrunk = (check: string | undefined): boolean => mergeQueueOf(check, []) === null;

export const isQueueCheck = (name: unknown, queue: MergeQueue | null): boolean =>
  queue !== null && name === queue.check;

/**
 * 列に入っているか。Mergify は、列に入った時に列のチェックを始め、マージするか外れると終える（条件を待つ間は neutral で終わっている）。
 * 列のチェックを付けないツール（none）では分からないので、入っていないと読む
 */
export const inQueue = (check: { status: string | null } | undefined): boolean =>
  check !== undefined && check.status !== "completed";

/** null は、列で待っている・列に入っていない・読まない理由で外れた */
export function queueExit(
  title: string | null | undefined,
  queue: MergeQueue | null,
): "failed" | "left" | null {
  const starts = (titles: readonly string[] = []) =>
    titles.some((t) => title?.trim().startsWith(t) === true);
  if (starts(queue?.failedTitles)) return "failed";
  return starts(queue?.leftTitles) ? "left" : null;
}
