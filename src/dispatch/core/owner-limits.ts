import * as v from "valibot";

import type { Limits, PeopleLimits } from "./ports.ts";
import type { SlotKind } from "./slot.ts";

/** 人が自分で選んだ数を、リポジトリ用の環境変数に重ねる名前（オーケストレーターが D1 から読んで置く。src/dispatch/owner-limits.ts） */
export const OWNER_LIMITS = "ownerLimits";

export const SLOT_KINDS = [
  "refine-priority",
  "refine-scope",
  "implement",
] as const satisfies SlotKind[];

/** registered: このアカウントに、自分の起動の口を登録しているか */
export type OwnerLimit = { login: string; kind: SlotKind; max: number; registered: boolean };

const rowSchema = v.object({
  login: v.string(),
  kind: v.picklist(SLOT_KINDS),
  max_issues: v.pipe(v.number(), v.integer(), v.minValue(1)),
  registered: v.number(),
});

/** 形の合わない行は使わない（その人は、リポジトリの数で動く） */
export function ownerLimitOf(row: unknown): OwnerLimit[] {
  const read = v.safeParse(rowSchema, row);
  if (!read.success) return [];
  const { login, kind, max_issues: max, registered } = read.output;
  return [{ login, kind, max, registered: registered === 1 }];
}

function repositoryLimit(limits: Limits, kind: SlotKind): number {
  if (kind === "implement" || limits.refinePerOwner === undefined) return limits.perOwner;
  return limits.refinePerOwner[kind === "refine-scope" ? "scope" : "priority"];
}

/** owner は小文字のログイン名（分からなければ空の文字） */
export const limitFor = (limits: Limits, owner: string, kind: SlotKind): number =>
  limits.people?.[owner]?.[kind] ?? repositoryLimit(limits, kind);

/**
 * 自分の口の無い人の回は、既定の口（ほかの人のアカウント）で動くので、その人の選んだ数でリポジトリの数を超えさせない。
 * 登録のある人は既定の口を使わない（src/dispatch/stored-ports.ts）ので、増えるのは自分の使用量だけ
 */
export const cappedLimit = (own: { max: number; registered: boolean }, repository: number) =>
  own.registered ? own.max : Math.min(own.max, repository);

export function withPeople(limits: Limits, owners: readonly OwnerLimit[]): Limits {
  if (owners.length === 0) return limits;
  const people: Record<string, PeopleLimits[string]> = {};
  for (const own of owners) {
    const max = cappedLimit(own, repositoryLimit(limits, own.kind));
    people[own.login] = { ...people[own.login], [own.kind]: max };
  }
  return { ...limits, people };
}
