import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";
import { CHECK_NAME as PROTECTIONS_CHECK_NAME } from "./merge-protections.ts";
import {
  type CheckRun,
  checkRunShape,
  nested,
  present,
  read,
  readEvent,
  rows,
  text,
} from "./schema.ts";

type Uncounted = { creator: string | null; context: string | null };

/**
 * draft の間も数えない commit status（null の欄は、どれでも当たる）。Ready の後か人の Approve の後でしか通らないものだけ。
 * マージの決まりは、付ける人（GitHub Actions か、手で流した人）が決まっていないので、名前で除く
 */
export const UNCOUNTED_STATUSES: readonly Uncounted[] = [
  { creator: "mergify[bot]", context: null },
  { creator: null, context: PROTECTIONS_CHECK_NAME },
];

const counts = (context: string | null, creator: string | null): boolean =>
  !UNCOUNTED_STATUSES.some(
    (u) =>
      (u.creator === null || u.creator === creator?.toLowerCase()) &&
      (u.context === null || u.context === context),
  );

const statusShape = record({
  context: text,
  state: text,
  creator: nested({ login: text }),
  updated_at: v.optional(v.string()),
});

type Status = v.InferOutput<typeof statusShape>;

const statusesShape = record({ statuses: rows(statusShape) });

const CONCLUSIONS: ReadonlyMap<string | null, string> = new Map([
  ["success", "success"],
  ["failure", "failure"],
  ["error", "failure"],
]);

/** `pending` と知らない state は、流れている途中にする */
function asCheckRun({ context, state, updated_at }: Status): CheckRun | null {
  const conclusion = CONCLUSIONS.get(state);
  const done = conclusion === undefined ? {} : { conclusion, completed_at: updated_at };
  const status = conclusion === undefined ? "in_progress" : "completed";
  return read(checkRunShape, { name: context, status, ...done });
}

/**
 * `GET /repos/{owner}/{repo}/commits/{sha}/statuses` の行（新しい順）を、チェックの形にする。同じ context は最初の 1 件（最新）
 * だけを読む
 */
export function statusRunsOf(json: unknown): CheckRun[] {
  const latest = new Map<string | null, Status>();
  for (const status of (read(statusesShape, json)?.statuses ?? []).filter(present)) {
    if (!latest.has(status.context)) latest.set(status.context, status);
  }
  return [...latest.values()]
    .filter((s) => counts(s.context, s.creator.login))
    .map(asCheckRun)
    .filter(present);
}

/** 数える commit status が付いた出来事（流れている途中も）なら、その commit */
export function countedStatusSha(event: string, payload: unknown): string | null {
  if (event !== "status") return null;
  const { sha, context, sender } = readEvent(payload);
  return counts(context, sender.login) ? sha : null;
}

/** draft の PR を見直す合図になる出来事（数える commit status が終わった）なら、その commit */
export const settledStatusSha = (event: string, payload: unknown): string | null =>
  CONCLUSIONS.has(readEvent(payload).state) ? countedStatusSha(event, payload) : null;
