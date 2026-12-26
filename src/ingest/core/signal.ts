import * as v from "valibot";

import { finiteNumber, intAtLeast, nonEmptyText, record } from "../../flow/core/schema.ts";
import type { IssueTurnEvent } from "../../github/core/github.ts";

/** 知らせの種類（フックの名前ごとに 1 つ） */
type SignalKind = "alive" | "waiting" | "denied" | "stop" | "end";

const KIND_BY_HOOK: Readonly<Record<string, SignalKind>> = {
  PostToolUse: "alive",
  Notification: "waiting",
  PermissionDenied: "denied",
  Stop: "stop",
  SessionEnd: "end",
};
const TOOL_HOOKS = new Set(["PostToolUse", "PermissionDenied"]);
/** 送る側は 200 文字で切る */
const MAX_FIELD = 200;
/** ISO 8601 の UTC（送る側は `Date#toISOString()` で作る） */
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;

const text = nonEmptyText(MAX_FIELD);

const SignalSchema = v.pipe(
  record({
    kind: v.picklist(Object.values(KIND_BY_HOOK)),
    session_id: text,
    hook: v.picklist(Object.keys(KIND_BY_HOOK)),
    tool: v.optional(text),
    at: v.pipe(v.string(), v.regex(ISO_UTC), v.transform(Date.parse), finiteNumber),
    issue: v.optional(intAtLeast(1)),
    round: v.optional(intAtLeast(0)),
  }),
  v.check(
    (s) => s.kind === KIND_BY_HOOK[s.hook] && (s.tool === undefined || TOOL_HOOKS.has(s.hook)),
  ),
  v.transform((s) => ({
    kind: s.kind,
    sessionId: s.session_id,
    hook: s.hook,
    tool: s.tool ?? null,
    at: s.at,
    issue: s.issue ?? null,
    round: s.round ?? null,
  })),
);

/**
 * フックの知らせ（`.claude/hooks/notify.mjs` が送る JSON）。
 * at は送った時刻（UNIX 時刻のミリ秒）。issue と round は、Routine の環境に番号があるときだけ付く。
 * tool は、道具を使った後（PostToolUse）と拒まれた（PermissionDenied）ときだけ付く。
 */
export type Signal = v.InferOutput<typeof SignalSchema>;

/**
 * 知らせの JSON を確かめて、残す形に直す。形が合わなければ null。
 * フックの名前と種類の組み合わせ・道具の名前が付くフックか・時刻の書き方・Issue（1 以上）と回（0 以上）を確かめる。
 */
export function parseSignal(input: unknown): Signal | null {
  const parsed = v.safeParse(SignalSchema, input);
  return parsed.success ? parsed.output : null;
}

/**
 * 知らせを、オーケストレーターが受ける番の出来事に直す。直せない知らせは null（「無し」）。
 * 生きている知らせ（alive）で、Issue と回があるものだけを、その回の生存（heartbeat）にする。時刻は受けた時刻を使う。
 */
export function signalToTurnEvent(signal: Signal, time: number): IssueTurnEvent | null {
  if (signal.kind !== "alive" || signal.issue === null || signal.round === null) return null;
  return { issue: signal.issue, event: { type: "heartbeat", run: signal.round, at: time } };
}
