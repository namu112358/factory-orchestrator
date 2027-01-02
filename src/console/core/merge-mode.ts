import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";
import { parseSettings } from "../../repository/core/registry.ts";

/** 「レビューする対象」。人の確認が多い順で、前の値は、後の値の確認をすべて含む（docs/design/console.md） */
const REVIEW_TARGETS = ["all", "behavior", "high-risk", "irreversible"] as const;
const target = v.picklist(REVIEW_TARGETS);
type ReviewTarget = v.InferOutput<typeof target>;

const changeSchema = record({
  repository: v.string(),
  target,
  /** 画面に出ていた、台帳の値。違っていたら、何から何へ変えるのかを人が見誤っているので、書かない */
  shown: v.nullable(v.string()),
  /** 支払い先の上限の 3 つを、人が確かめたか */
  limits_checked: v.boolean(),
});

export type TargetChange = v.InferOutput<typeof changeSchema>;

export function parseTargetChange(body: unknown): TargetChange | null {
  const read = v.safeParse(changeSchema, body);
  return read.success ? read.output : null;
}

export type SavedTarget = {
  /** 台帳の値そのまま。null は、まだ選んでいないか、読めない（unread） */
  value: string | null;
  /** 当たる段。まだ選んでいなければ既定の段。null は、読めない（unread） */
  target: ReviewTarget | null;
  /** 前の値の自律型で、支払い先の上限を確かめていないので、「高危険度のみ」でも費用が増える PR が待つ */
  costs_wait: boolean;
  unread: boolean;
};

/** 選んでいないリポジトリの段。本体の Worker（approvalModeOf）の既定と同じ（一致は test/core/console-merge-mode.test.ts が確かめる） */
const DEFAULT_TARGET: ReviewTarget = "behavior";

/** 前の Merge Mode の値（慎重型と自律型）が当たる段 */
const FORMER: ReadonlyMap<string, ReviewTarget> = new Map([
  ["hitl", "behavior"],
  ["hotl", "high-risk"],
]);

export function savedTarget(settings: string): SavedTarget & { malformed: boolean } {
  const { settings: saved, ignored, malformed } = parseSettings(settings);
  const value = saved["MERGE_MODE"] ?? null;
  const unreadable = malformed || ignored.includes("MERGE_MODE");
  const current = v.safeParse(target, value ?? (unreadable ? null : DEFAULT_TARGET));
  const found = current.success ? current.output : (FORMER.get(value ?? "") ?? null);
  return {
    value,
    target: found,
    // 本体の Worker（approvalModeOf）と同じく、"true" だけを入と読む
    costs_wait: value === "hotl" && saved["COSTS_CAPPED"] !== "true",
    unread: found === null,
    malformed,
  };
}

/**
 * 支払い先の上限を確かめてからでないと、書けないか。新しい値どうしで確認が増えるときだけは要らない。
 * 前の値からは、費用を任せていた自律型でも確かめ直す（確かめた記録が、新しい値には無いため）
 */
export function needsLimitsCheck(from: string | null, to: ReviewTarget): boolean {
  if (to === "all" || to === "behavior") return false;
  const before = REVIEW_TARGETS.findIndex((one) => one === from);
  return before <= REVIEW_TARGETS.indexOf(to);
}
