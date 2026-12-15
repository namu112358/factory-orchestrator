import type { IssueTurnEvent } from "./github.ts";

/** 知らせの種類（フックの名前ごとに 1 つ） */
export type SignalKind = "alive" | "waiting" | "denied" | "stop" | "end";

/**
 * フックの知らせ（`.claude/hooks/notify.mjs` が送る JSON）。
 * at は送った時刻（UNIX 時刻のミリ秒）。issue と round は、Routine の環境に番号があるときだけ付く。
 * tool は、道具を使った後（PostToolUse）と拒まれた（PermissionDenied）ときだけ付く。
 */
export type Signal = {
  kind: SignalKind;
  sessionId: string;
  hook: string;
  tool: string | null;
  at: number;
  issue: number | null;
  round: number | null;
};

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
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

const text = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= MAX_FIELD;
const intAtLeast = (v: unknown, min: number): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min;

function optionalInt(input: Record<string, unknown>, key: string, min: number) {
  const v = input[key];
  if (v === undefined) return { ok: true as const, value: null };
  return intAtLeast(v, min) ? { ok: true as const, value: v } : { ok: false as const };
}

/**
 * 知らせの JSON を確かめて、残す形に直す。形が合わなければ null。
 * フックの名前と種類の組み合わせ・道具の名前が付くフックか・時刻の書き方・Issue（1 以上）と回（0 以上）を確かめる。
 */
export function parseSignal(input: unknown): Signal | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const s = input as Record<string, unknown>;
  const { kind, session_id: sessionId, hook, tool, at } = s;
  if (typeof hook !== "string" || !Object.hasOwn(KIND_BY_HOOK, hook)) return null;
  if (kind !== KIND_BY_HOOK[hook] || !text(sessionId)) return null;
  if (tool !== undefined && (!TOOL_HOOKS.has(hook) || !text(tool))) return null;
  if (typeof at !== "string" || !ISO_UTC.test(at)) return null;
  const time = Date.parse(at);
  const issue = optionalInt(s, "issue", 1);
  const round = optionalInt(s, "round", 0);
  if (!Number.isFinite(time) || !issue.ok || !round.ok) return null;
  return {
    kind: KIND_BY_HOOK[hook],
    sessionId,
    hook,
    tool: tool ?? null,
    at: time,
    issue: issue.value,
    round: round.value,
  };
}

/**
 * 知らせを、指揮が受ける番の出来事に直す。直せない知らせは null（「無し」）。
 * 生きている知らせ（alive）で、Issue と回があるものだけを、その回の生存（heartbeat）にする。時刻は受けた時刻を使う。
 */
export function signalToTurnEvent(signal: Signal, time: number): IssueTurnEvent | null {
  if (signal.kind !== "alive" || signal.issue === null || signal.round === null) return null;
  return { issue: signal.issue, event: { type: "heartbeat", run: signal.round, at: time } };
}
