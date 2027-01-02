import * as v from "valibot";

import { limitMs } from "../../flow/core/limits.ts";
import {
  listed,
  login,
  loginKey,
  noteOwner,
  type OwnerRecord,
  ownerOf,
  type Placed,
  replaceable,
} from "../../flow/core/person.ts";
import { nonEmptyText, positiveInt, record } from "../../flow/core/schema.ts";
import type { Action } from "../../flow/core/types.ts";
import { nested, read, text } from "../../github/core/schema.ts";

const AssignRequestSchema = record({
  kind: v.literal("assign"),
  issue: positiveInt,
  login: nonEmptyText(),
  // 頼んだ時刻。前の版が積んだ頼みには無い
  at: v.optional(v.number()),
});

/**
 * 実装の札を付けた人を Issue の担当者にする頼み（GitHub への写しのキューの中身。src/flow/core/person.ts の handoffOf）
 */
export type AssignRequest = v.InferOutput<typeof AssignRequestSchema>;

export const assignRequestOf = (a: Extract<Action, { type: "assign" }>): AssignRequest => ({
  kind: "assign",
  issue: a.issue,
  login: a.login,
  ...(a.at === undefined ? {} : { at: a.at }),
});

export function isAssignRequest(x: unknown): x is AssignRequest {
  return v.is(AssignRequestSchema, x);
}

const assigneesShape = record({ assignees: v.array(nested({ login: text })) });
const stateShape = record({ state: text });

/** stale: 閉じた Issue・人が担当者を明示的に入れた Issue・担当者が bot だけの Issue・読めない答え */
export type AssignStep =
  | { kind: "go"; add: boolean; remove: string[] }
  | { kind: "unchanged" }
  | { kind: "stale" };

/**
 * `GET /repos/{owner}/{repo}/issues/{n}` の答えとの差分だけを書く。頼んだ後に人が入れた担当者は控え（placed）に無いので、残る。
 * 付けた後に外せず受け直したときは、もう付いているので外すだけになる
 */
export function assignStep(
  request: AssignRequest,
  issue: unknown,
  placed: readonly Placed[],
): AssignStep {
  const now = openAssignees(issue);
  if (now === null || !replaceable(now, placed)) return { kind: "stale" };
  const remove = now.filter((l) => login(l) !== null && loginKey(l) !== loginKey(request.login));
  const add = !listed(now, request.login);
  return add || remove.length > 0 ? { kind: "go", add, remove } : { kind: "unchanged" };
}

/** 閉じた Issue・読めない答えなら null */
const openAssignees = (issue: unknown): string[] | null =>
  read(stateShape, issue)?.state === "open" ? assigneesIn(issue) : null;

/** Issue を読んだ・担当者を書いた答えの担当者（bot も）。担当者の欄の無い答えなら null */
export const assigneesIn = (issue: unknown): string[] | null =>
  read(assigneesShape, issue)?.assignees.flatMap((a) => (a.login ? [a.login] : [])) ?? null;

/** 担当者にする人と、頼んだ時刻 */
export type Handoff = { login: string; at: number };

/** 終えた頼みが、待っている付け替えか（login が null なら、空の担当者を埋める頼み） */
export function settles(handoff: Handoff | null, name: string | null): boolean {
  if (handoff === null || name === null) return false;
  return loginKey(handoff.login) === loginKey(name);
}

/** 書き込みが失敗し続けても、起動を止めたままにしない */
const HANDOFF_WAIT_MS = limitMs("handoff-wait");

/** 起動を待たせる期限を過ぎて届いた頼みか（過ぎた後は、前の担当者の回がもう動いていることがある） */
export const overdue = ({ at }: AssignRequest, now: number): boolean =>
  at !== undefined && at + HANDOFF_WAIT_MS <= now;

/**
 * 付け替えの書き込みを待って起動を待たせるなら、待つ期限。待たずに始めると、その回は前の担当者のものになる。書く前に頼んだ人の
 * ものとして始めると、担当者にできない人だったときに、担当者と回の持ち主がずれる。もう頼んだ人が持ち主なら待たない
 */
export function handoffUntil(
  owners: OwnerRecord,
  handoff: Handoff | null,
  now: number,
): number | null {
  if (handoff === null) return null;
  const owner = ownerOf(owners)?.login ?? "";
  const until = handoff.at + HANDOFF_WAIT_MS;
  return loginKey(owner) === loginKey(handoff.login) || until <= now ? null : until;
}

/** GitHub の答えにあった担当者と、その答えを頼んだ時刻 */
export type LiveAssignees = { assignees: readonly string[]; at: number };

/**
 * 頼みを終えたときに担当者に入っていない人の控えを、外れたものにする。login があれば、その人だけ（並んで流れる後の頼みが、書く前に
 * 控えた人を消さない）。すぐに消さないのは、書き込みの出来事が、順が入れ替わって後から届くため（Placed の goneAt）
 */
export const gone = (
  placed: OwnerRecord["placed"],
  only: string | null,
  { assignees, at }: LiveAssignees,
): OwnerRecord["placed"] =>
  placed?.map((p) => {
    const asked = only === null || loginKey(p.login) === loginKey(only);
    const out = asked && p.goneAt === undefined && !listed(assignees, p.login);
    return out ? { ...p, goneAt: at } : p;
  }) ?? null;

/**
 * 受け手が最後に読んだ担当者を足した材料。人が替えた・自分が書いた出来事は、書き終えた知らせより後に届くことがあるので、待たずに
 * 合わせる。それより新しい出来事をもう読んでいれば替えない
 */
export const withLive = (owners: OwnerRecord, { assignees, at }: LiveAssignees): OwnerRecord =>
  noteOwner(
    owners,
    { sender: null, assignee: null, author: null, mark: false, assignees },
    // GitHub の時刻は秒までなので、頼んだのと同じ秒の出来事を古いものとして捨てないように、秒に落とす
    at - (at % 1000),
  );
