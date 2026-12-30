import * as v from "valibot";

import {
  listed,
  login,
  loginKey,
  type OwnerRecord,
  ownerOf,
  type Placed,
  placedNow,
  replaceable,
} from "../../flow/core/person.ts";
import { nonEmptyText, positiveInt, record } from "../../flow/core/schema.ts";
import type { Action } from "../../flow/core/types.ts";
import { nested, read, rows, text } from "../../github/core/schema.ts";

const AssignRequestSchema = record({
  kind: v.literal("assign"),
  issue: positiveInt,
  login: nonEmptyText(),
});

/**
 * 実装の札を付けた人を Issue の担当者にする頼み（GitHub への写しのキューの中身。src/flow/core/person.ts の handoffOf）
 */
export type AssignRequest = v.InferOutput<typeof AssignRequestSchema>;

export const assignRequestOf = (a: Extract<Action, { type: "assign" }>): AssignRequest => ({
  kind: "assign",
  issue: a.issue,
  login: a.login,
});

export function isAssignRequest(x: unknown): x is AssignRequest {
  return v.is(AssignRequestSchema, x);
}

const issueShape = record({ state: text, assignees: rows(nested({ login: text })) });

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
function openAssignees(issue: unknown): string[] | null {
  const r = read(issueShape, issue);
  if (r?.state !== "open") return null;
  return r.assignees.flatMap((a) => (a?.login ? [a.login] : []));
}

/** 担当者にする人と、頼んだ時刻 */
export type Handoff = { login: string; at: number };

/** 書き込みが失敗し続けても、起動を止めたままにしない */
const HANDOFF_WAIT_MS = 5 * 60_000;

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

/**
 * 付け替えを書き終えた後の材料。書き込みの出来事はこれより後に届くことがあるので、待たずに担当者を替える。書いた後の出来事を
 * もう読んでいれば、そちらが新しいので替えない
 */
export function handedOver(owners: OwnerRecord, name: string): OwnerRecord {
  const written = placedNow(owners.placed).find((p) => loginKey(p.login) === loginKey(name));
  if (written === undefined || (owners.seenAt ?? 0) > written.at) return owners;
  // GitHub の時刻は秒までなので、書いたのと同じ秒の出来事を古いものとして捨てないように、秒に落とす
  return { ...owners, assignee: name, seenAt: written.at - (written.at % 1000) };
}
