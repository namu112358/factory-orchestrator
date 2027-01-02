import { GATE_CHECKS } from "../../flow/core/rules.ts";
import { inQueue, isQueueCheck, type MergeQueue } from "../../repository/core/merge-queue.ts";
import { conclusionOf } from "../../repository/core/naming.ts";
import { type CheckRun, present } from "./schema.ts";

/** 頭の commit の、CI のまとめかレビューの合否。failure は failure・timed_out。none はチェックが無い */
export type CheckState =
  | "success"
  | "failure"
  | "pending"
  | "cancelled"
  | "action_required"
  | "none";

/** completedAt は、いちばん新しく終わったチェックの時刻。unread: 数えなかったチェック（列に入っている間など）に、通っていないものがある */
export type Check = { state: CheckState; completedAt: number | null; unread?: true };

/** neutral・skipped・stale は、通ったとも落ちたとも読まない（ここに無い結論は、まだ） */
const STATE_OF_CONCLUSION: ReadonlyMap<string | null, CheckState> = new Map([
  ["success", "success"],
  ["failure", "failure"],
  ["timed_out", "failure"],
  ["cancelled", "cancelled"],
  ["action_required", "action_required"],
]);

export function stateOf(run: CheckRun): CheckState {
  if (run.status !== "completed") return "pending";
  return STATE_OF_CONCLUSION.get(conclusionOf(run)) ?? "pending";
}

/** 名前を設定に書いていないチェックは、流れなかった（skipped）・合否を付けない（neutral）も通ったと読む（GitHub の必須チェックと同じ） */
export const extraStateOf = (run: CheckRun): CheckState =>
  run.status === "completed" && (run.conclusion === "skipped" || run.conclusion === "neutral")
    ? "success"
    : stateOf(run);

/** 強い順（まとめは、含まれるいちばん強いもの） */
const ORDER: readonly CheckState[] = [
  "failure",
  "cancelled",
  "action_required",
  "pending",
  "success",
];

export function combine(runs: CheckRun[], read = stateOf): Check {
  if (runs.length === 0) return { state: "none", completedAt: null };
  const states = new Set(runs.map(read));
  const state = ORDER.find((s) => states.has(s)) ?? "pending";
  const done = runs.map((r) => r.completed_at).filter(present);
  return { state, completedAt: done.length === 0 ? null : Math.max(...done) };
}

/** 必ず現れるはずの名前がそろわない（none）ことは、ほかが通っていても隠さない */
const MERGE_ORDER: readonly CheckState[] = [...ORDER.slice(0, -1), "none", "success"];

/** 設定の名前のまとめに、ほかのチェックのまとめ（1 つも無ければ none）を重ねる。unread は、数えなかったもの */
export function withExtra(named: Check, extra: Check, unread: CheckRun[]): Check {
  if (unread.some((r) => extraStateOf(r) !== "success")) return { ...named, unread: true };
  if (extra.state === "none") return named;
  const state = MERGE_ORDER.find((s) => s === named.state || s === extra.state) ?? "pending";
  const done = [named.completedAt, extra.completedAt].filter(present);
  return { state, completedAt: done.length === 0 ? null : Math.max(...done) };
}

/** マージの列のチェック（付いていなければ undefined） */
export const queueRunOf = (runs: CheckRun[], queue: MergeQueue | null): CheckRun | undefined =>
  latest(runs.filter((r) => isQueueCheck(r.name, queue)))[0];

/** 名前を知らないチェックも数えるか（draft の渡し方は observe.ts の readChecks） */
export const countsExtra = (draft: boolean | null, queue: CheckRun | undefined): boolean =>
  draft !== null && (draft || !inQueue(queue));

/** 通っていないチェックが、最後に始まったか終わった時刻。extra は、名前を設定に書いていないもの */
export function lastMoveOf(named: CheckRun[], extra: CheckRun[]): number | null {
  const open = [
    ...named.filter((r) => stateOf(r) !== "success"),
    ...extra.filter((r) => extraStateOf(r) !== "success"),
  ];
  const times = open.flatMap((r) => [r.started_at, r.completed_at]).filter(present);
  return times.length === 0 ? null : Math.max(...times);
}

/** 同じチェック（keyOf が同じ）が何度も流れたら、いちばん新しく始まったものだけを残す */
export function latest(
  list: CheckRun[],
  keyOf: (run: CheckRun) => string = (r) => r.name ?? "",
): CheckRun[] {
  const byKey = new Map<string, CheckRun>();
  for (const r of list) {
    const key = keyOf(r);
    const prev = byKey.get(key);
    const t = r.started_at ?? 0;
    if (!prev || (prev.started_at ?? 0) <= t) byKey.set(key, r);
  }
  return [...byKey.values()];
}

/**
 * 分けたジョブ（`check-*`。.github/workflows/ci.yml）は付いたのに、まとめのジョブ（`check`）がまだ無い。`needs` のあるジョブは、
 * 待つジョブが終わるまでチェックとして現れないので、流れている途中と読む（ほかの門だけが先に通って、CI の合格と読まれないように）
 */
export const awaitsSummary = (runs: CheckRun[], name: string): boolean =>
  !runs.some((r) => r.name === name) &&
  runs.some((r) => r.app.slug === "github-actions" && r.name?.startsWith(`${name}-`) === true);

/** 付いている門のチェックと、付くはず（knownGates）なのに付いていない門のチェック */
export function gatesOf(
  runs: CheckRun[],
  knownGates: readonly string[],
): { gateSeen: string[]; gateMissing: string[] } {
  const gateSeen = GATE_CHECKS.filter((g) =>
    runs.some((r) => r.name === g.name && r.app.slug === g.appSlug),
  ).map((g) => g.name);
  const gateMissing = GATE_CHECKS.map((g) => g.name).filter(
    (name) => knownGates.includes(name) && !gateSeen.includes(name),
  );
  return { gateSeen, gateMissing };
}
