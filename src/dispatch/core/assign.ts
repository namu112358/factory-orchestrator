import * as v from "valibot";

import { listed, login, loginKey, type Placed, replaceable } from "../../flow/core/person.ts";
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
  const r = read(issueShape, issue);
  if (r === null || r.state !== "open") return { kind: "stale" };
  const now = r.assignees.flatMap((a) => (a?.login ? [a.login] : []));
  if (!replaceable(now, placed)) return { kind: "stale" };
  const remove = now.filter((l) => login(l) !== null && loginKey(l) !== loginKey(request.login));
  const add = !listed(now, request.login);
  return add || remove.length > 0 ? { kind: "go", add, remove } : { kind: "unchanged" };
}
