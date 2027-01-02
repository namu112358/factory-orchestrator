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

/** 門のチェックの動かし直し（director/core/requeue.ts） */
const retrySchema = v.object({ tries: v.number(), nextAt: v.number() });
export type GateRetry = v.InferOutput<typeof retrySchema>;

/** 後から足した欄。前の版の控えに無くても、形が合わなくても null と読み、控えの全部は捨てない */
const added = <S extends v.GenericSchema>(schema: S) =>
  v.optional(v.fallback(v.nullable(schema), null), null);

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
  /** 動かし直していなければ null（前の版の控えには無い） */
  retry: v.optional(v.nullable(retrySchema), null),
  /** 同じリポジトリの親（無いか、別のリポジトリにあれば null） */
  parent: added(v.number()),
  /** 子の数（閉じたものと、別のリポジトリのものも入る） */
  children: added(v.object({ total: v.number(), completed: v.number() })),
  /**
   * 開いている前提。blockedBy は着手を止めた数で、合図の無い Issue では 0 になる。issues は同じリポジトリの分だけの番号で、
   * 読めなければ null。これが null か count より少なければ、番号の分からない前提がある
   */
  blockers: added(v.object({ count: v.number(), issues: v.nullable(v.array(v.number())) })),
});
export type SnapshotIssue = v.InferOutput<typeof issueSchema>;

/** 起動用 API の持ち主（小文字のログイン名）の、休みの Claude のアカウント。until を過ぎたものは、試しているところ */
const restSchema = v.object({
  owner: v.string(),
  account: v.string(),
  until: v.number(),
  /** 控えを書いたときに、持ち主の口のどれかが使っていたか（前の版の控えには無い） */
  inUse: v.optional(v.boolean()),
});
export type SnapshotRest = v.InferOutput<typeof restSchema>;

/** 書き込みの上限に当たった日の記録（docs/design/director.md の「上限に当たった履歴」） */
const limitHitSchema = v.object({
  /** UTC の日付 */
  day: v.string(),
  /** throttle: 書く量の絞り・outbox: 溜め置きの上限・pace: 1 時間に D1 へ書く行の上限 */
  limit: v.picklist(["throttle", "outbox", "pace"]),
  /** その日に最初に当たった時刻（記録を始める前の日は null） */
  at: v.nullable(v.number()),
  /** dropped: 捨てた・delayed: 待たせただけで、後で書く */
  effect: v.picklist(["dropped", "delayed"]),
  targets: v.array(v.picklist(["fine-records", "sql-usage", "d1-writes"])),
  /** 捨てた細かい記録の数 */
  dropped: v.number(),
});
export type LimitHit = v.InferOutput<typeof limitHitSchema>;

const snapshotSchema = v.object({
  /** 合図の無い Issue も自動のリファインメントで拾うか（core/auto-stage.ts の autoRefines） */
  autoRefine: v.boolean(),
  issues: v.array(issueSchema),
  /** 見直しが GitHub の読みの残りか任意の上限で全部止まっているとき、動き出す見込みの時刻（過ぎた時刻も残る。前の版の控えには無い） */
  stoppedUntil: v.optional(v.fallback(v.nullable(v.number()), null), null),
  /** 全員の休みが入るので、画面には本人の分だけを出す（前の版の控えには無い。知らない形は、休み無しと読む） */
  accountRests: v.optional(v.fallback(v.array(restSchema), []), []),
  /** 新しい日の順。当たった日が無ければ空、オーケストレーターから読めなかった回は null */
  limitHits: added(v.array(limitHitSchema)),
});
export type IssueSnapshot = v.InferOutput<typeof snapshotSchema>;

const reviewSchema = v.object({ phase, wait });
export type Reviewed = v.InferOutput<typeof reviewSchema>;

export const parseReviewed = (row: { phase: unknown; wait: unknown }): Reviewed =>
  v.parse(reviewSchema, row);

const actionSchema = v.variant("type", [
  v.object({ type: v.literal("gates-settled") }),
  v.object({ type: v.literal("update-branch"), retry: v.optional(retrySchema) }),
]);

/** 見直しの記録の動き（update-branch か gates-settled）から、動かし直しの変わったところを読む。undefined は変わらない */
export function parseRetry(action: string | null): GateRetry | null | undefined {
  if (action === null) return undefined;
  const read = v.safeParse(v.pipe(v.string(), v.parseJson(), actionSchema), action);
  if (!read.success) return undefined;
  return read.output.type === "gates-settled" ? null : read.output.retry;
}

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
