import * as v from "valibot";

import { listed, loginKey } from "../../flow/core/person.ts";
import { nonEmptyText, positiveInt, record } from "../../flow/core/schema.ts";
import type { Action } from "../../flow/core/types.ts";
import { nested, read, rows, text } from "../../github/core/schema.ts";

const AssignRequestSchema = record({
  kind: v.literal("assign"),
  issue: positiveInt,
  login: nonEmptyText(),
  from: v.array(nonEmptyText()),
});

/**
 * 着手の札を付けた人を Issue の担当者にする頼み（GitHub への写しのキューの中身。src/flow/core/person.ts の handoffOf）
 */
export type AssignRequest = v.InferOutput<typeof AssignRequestSchema>;

export const assignRequestOf = (a: Extract<Action, { type: "assign" }>): AssignRequest => ({
  kind: "assign",
  issue: a.issue,
  login: a.login,
  from: a.from,
});

export function isAssignRequest(x: unknown): x is AssignRequest {
  return v.is(AssignRequestSchema, x);
}

const issueShape = record({ state: text, assignees: rows(nested({ login: text })) });

/** stale: 閉じた Issue・頼んだ後に人が担当者を替えた Issue・読めない答え */
type AssignStep =
  | { kind: "go"; add: boolean; remove: string[] }
  | { kind: "unchanged" }
  | { kind: "stale" };

/**
 * `GET /repos/{owner}/{repo}/issues/{n}` の答えとの差分だけを書く。付けた後に外せず受け直したときは、もう付いているので外すだけになる
 */
export function assignStep(request: AssignRequest, issue: unknown): AssignStep {
  const r = read(issueShape, issue);
  if (r === null || r.state !== "open") return { kind: "stale" };
  const now = r.assignees.flatMap((a) => (a?.login ? [a.login] : []));
  const remove = now.filter((l) => loginKey(l) !== loginKey(request.login));
  if (!remove.every((l) => listed(request.from, l))) return { kind: "stale" };
  const add = !listed(now, request.login);
  return add || remove.length > 0 ? { kind: "go", add, remove } : { kind: "unchanged" };
}
