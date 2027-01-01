import * as v from "valibot";

import { SLOT_KINDS } from "../../dispatch/core/owner-limits.ts";
import {
  type LimitVars,
  parseLimits,
  parseRefineLimits,
  REFINE_LIMIT_VARS,
} from "../../dispatch/core/ports.ts";
import type { SlotKind } from "../../dispatch/core/slot.ts";
import type { SnapshotIssue } from "../../flow/core/issue-snapshot.ts";
import { limitOf } from "../../flow/core/limits.ts";
import { record } from "../../flow/core/schema.ts";
import { refineLaneOf } from "../../flow/core/triage.ts";
import type { Phase } from "../../flow/core/types.ts";
import { parseSettings } from "../../repository/core/registry.ts";

/**
 * 同時に進める Issue の数（1 人あたり）を、管理画面からリポジトリごとに決める（docs/design/console.md の「同時に進める数を変える」）
 */
export const LIMIT_NAMES = {
  implement: "WIP_LIMIT_PER_OWNER",
  "refine-scope": REFINE_LIMIT_VARS.scope,
  "refine-priority": REFINE_LIMIT_VARS.priority,
} as const satisfies Record<SlotKind, string>;

const MAX_LIMIT = limitOf("console-wip-choice");

export const LIMIT_MALFORMED = `数の形が合いません（1 から ${MAX_LIMIT} の整数）`;

// 0 は受けない。人が頼んだ Issue まで、理由の見えないまま待ち続ける（止めるのは動かし方の「stop」）
const limitSchema = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(MAX_LIMIT));

const changeSchema = record({
  repository: v.string(),
  kind: v.picklist(SLOT_KINDS),
  limit: limitSchema,
  /** 画面に出ていた今の数。違っていたら、増えるのか減るのかを人が見誤っているので、書かない */
  shown: v.nullable(v.number()),
});

export type LimitChange = v.InferOutput<typeof changeSchema>;

export function parseLimitChange(body: unknown): LimitChange | null {
  const read = v.safeParse(changeSchema, body);
  return read.success ? read.output : null;
}

const ownChangeSchema = record({
  repository: v.string(),
  kind: v.picklist(SLOT_KINDS),
  /** null は、リポジトリの数に合わせる */
  limit: v.nullable(limitSchema),
  /** 画面に出ていた、自分の数と既定。どちらかが古いと、増えるのか減るのかを見誤る */
  shown: record({ own: v.nullable(v.number()), shared: v.nullable(v.number()) }),
});

export type OwnLimitChange = v.InferOutput<typeof ownChangeSchema>;

export function parseOwnLimitChange(body: unknown): OwnLimitChange | null {
  const read = v.safeParse(ownChangeSchema, body);
  return read.success ? read.output : null;
}

type Vars = Readonly<Record<string, string>>;

/** 本体の Worker と同じ読み方（src/dispatch/ports.ts の limitsOf・refineLimitsOf） */
function effective(vars: Vars): Record<SlotKind, number> {
  const { perOwner } = parseLimits(vars as LimitVars).limits;
  const { scope, priority } = REFINE_LIMIT_VARS;
  const refine = parseRefineLimits({ scope: vars[scope], priority: vars[priority] }).limits;
  return {
    implement: perOwner,
    "refine-scope": refine.scope,
    "refine-priority": refine.priority,
  };
}

/** null は、台帳に設定が無く、本体の Worker の環境の値もまだ伝わっていない（分からない） */
type Shown = Record<SlotKind, number | null>;

/** base: 本体の Worker の環境に置いた値（まだ伝わっていなければ null）。台帳の設定が勝つ */
export function limitsOf(
  settings: string,
  base: Vars | null,
): { limits: Shown; saved: Shown; malformed: boolean } {
  const read = parseSettings(settings);
  const now = effective({ ...base, ...read.settings });
  const only = (known: (kind: SlotKind) => boolean): Shown => ({
    implement: known("implement") ? now.implement : null,
    "refine-scope": known("refine-scope") ? now["refine-scope"] : null,
    "refine-priority": known("refine-priority") ? now["refine-priority"] : null,
  });
  const saved = (kind: SlotKind): boolean => read.settings[LIMIT_NAMES[kind]] !== undefined;
  return {
    limits: only((kind) => base !== null || saved(kind)),
    saved: only(saved),
    malformed: read.malformed,
  };
}

/** すべての仕事と人を合わせた上限（無ければ null）。画面からは変えられない。known: 本体の Worker の値が伝わっているか */
export const totalLimitOf = (base: Vars | null): { total: number | null; known: boolean } => ({
  total: parseLimits((base ?? {}) as LimitVars).limits.total,
  known: base !== null,
});

const BUSY: Readonly<Partial<Record<Phase, "refine" | "implement">>> = {
  refining: "refine",
  researching: "refine",
  implementing: "implement",
  fixing: "implement",
  "review-wait": "implement",
};

/** 着手の前で、枠を待っている状態 */
const WAITING: typeof BUSY = {
  "refine-wait": "refine",
  "research-wait": "refine",
  "implement-wait": "implement",
};

type SlotIssue = Pick<SnapshotIssue, "phase" | "labels">;

const kindIn = (
  works: typeof BUSY,
  { phase, labels }: SlotIssue,
  { mode }: { mode: string },
): SlotKind | null => {
  const work = mode === "live" && phase !== null ? works[phase] : undefined;
  return work === "refine" ? `refine-${refineLaneOf(labels)}` : (work ?? null);
};

/**
 * 今、どの数に入っているか（入っていなければ null）。控えにはリファインメントを始めたときの見立てが無いので、
 * 始めた後に見立てが変わった Issue だけ、本体の数え方とずれることがある
 */
export const slotOf = (issue: SlotIssue, setting: { mode: string }): SlotKind | null =>
  kindIn(BUSY, issue, setting);

/** 始まるとしたら、どの数に入るか（着手を待っていなければ null） */
export const waitSlotOf = (issue: SlotIssue, setting: { mode: string }): SlotKind | null =>
  kindIn(WAITING, issue, setting);
