/**
 * 開いている Issue の控え（D1 の issue_snapshots）。本体の Worker が毎時置き、管理画面が読む。
 * 2 つの Worker は別々に配るので、形の合わない控えは、無いものとして読む
 */
import * as v from "valibot";

import { FLOW } from "./flow.ts";
import { LABELS } from "./labels.ts";
import { PHASES, WAIT_REASONS } from "./types.ts";

/** 知らない状態・理由（新しい版の本体の Worker が置いたもの）は null と読む */
const phase = v.fallback(v.nullable(v.picklist(PHASES)), null);
const wait = v.fallback(v.nullable(v.picklist(WAIT_REASONS)), null);

const issueSchema = v.object({
  issue: v.number(),
  title: v.string(),
  /** 担当者（いなければ作った人）のログイン名 */
  people: v.array(v.string()),
  /** 流れを決めるラベルだけ */
  labels: v.array(v.string()),
  /** 台帳に無ければ null */
  phase,
  wait,
  since: v.nullable(v.number()),
  blockedBy: v.number(),
  overlapWith: v.array(v.number()),
  linkedHold: v.nullable(v.number()),
  autoSkip: v.nullable(v.string()),
});
export type SnapshotIssue = v.InferOutput<typeof issueSchema>;

const snapshotSchema = v.object({
  /** 優先度のラベルで自動のリファインメントを拾う設定（PLAN_AUTO_REFINE）か */
  autoRefine: v.boolean(),
  issues: v.array(issueSchema),
});
export type IssueSnapshot = v.InferOutput<typeof snapshotSchema>;

const reviewSchema = v.object({ phase, wait });
export type Reviewed = v.InferOutput<typeof reviewSchema>;

export const parseReviewed = (row: { phase: unknown; wait: unknown }): Reviewed =>
  v.parse(reviewSchema, row);

export function parseSnapshot(text: string | null): IssueSnapshot | null {
  if (text === null) return null;
  try {
    const read = v.safeParse(snapshotSchema, JSON.parse(text));
    return read.success ? read.output : null;
  } catch {
    return null;
  }
}

const FLOW_LABELS: ReadonlySet<string> = new Set([
  ...Object.values(LABELS),
  ...FLOW.triage.map((t) => t.name),
]);

/** ほかのラベルは、リポジトリごとの内輪の名前がありうるので、控えに入れない */
export const flowLabels = (names: readonly string[]): string[] =>
  names.filter((name) => FLOW_LABELS.has(name));
