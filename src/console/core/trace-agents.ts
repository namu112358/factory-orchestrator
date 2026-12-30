import { type MadeRow, pullAt, type WorkRow } from "./trace-share.ts";
/** 1 つの PR のトレースのうち、回・エージェント・AI の呼び出し・道具のスパン（docs/design/console.md の「PR のトレース」） */
import type { AgentSpan, Result, TraceSpan } from "./trace.ts";

/** 取れた回と、そのセッション。session_id が null なのは、/claim で名乗らなかった回 */
export type ClaimRow = {
  run: number;
  job: string | null;
  session_id: string | null;
  claimed_at: number;
  ended_at: number | null;
  end_kind: string | null;
  outcome: string | null;
};

/** at は終わりの時刻。of_subagent は、agent_id の値が無くても、サブエージェントの分だと分かる行 */
export type EventRow = {
  id: string;
  session_id: string;
  name: string;
  at: number;
  duration_ms: number;
  tool_name: string | null;
  success: number | null;
  model: string | null;
  cost_usd: number | null;
  agent_id: string | null;
  parent_agent_id: string | null;
  of_subagent: number;
};

/** 時刻の範囲と、エージェントを持つもの。人と進めた分はセッションが 1 つの回になる */
type TraceRun = {
  id: string;
  name: string;
  session_id: string | null;
  start: number | null;
  end: number | null;
  result: Result;
};

const API_REQUEST = "claude_code.api_request";
const TOOL_RESULT = "claude_code.tool_result";

const startOf = (event: EventRow): number => event.at - event.duration_ms;
/** 引数に広げると、出来事の多いセッションでスタックがあふれる */
const earliest = (events: readonly EventRow[]): number | null =>
  events.reduce<number | null>((min, e) => Math.min(min ?? Infinity, startOf(e)), null);
const latest = (events: readonly EventRow[]): number | null =>
  events.reduce<number | null>((max, e) => Math.max(max ?? -Infinity, e.at), null);

const SUCCEEDED: ReadonlySet<string | null> = new Set([
  "pr-created",
  "refined",
  "refined-interactive",
  "fixed",
]);

const BROKEN_ENDS: ReadonlySet<string | null> = new Set(["expired", "fire-failed"]);

function runResult({ end_kind, outcome }: ClaimRow): Result {
  if (BROKEN_ENDS.has(end_kind)) return "failure";
  if (outcome === "failed") return "failure";
  return SUCCEEDED.has(outcome) ? "success" : null;
}

/** 同じセッションが 2 度取っていても、はじめの回だけに入れる（費用を二重に数えない）。claims は取れた時刻の順 */
export function claimedRuns(claims: readonly ClaimRow[]): TraceRun[] {
  const runs = new Map<string, TraceRun>();
  for (const claim of claims) {
    const key = claim.session_id ?? `run-${claim.run}`;
    if (runs.has(key)) continue;
    runs.set(key, {
      id: `run:${key}`,
      name: claim.job ?? "unknown",
      session_id: claim.session_id,
      start: claim.claimed_at,
      end: claim.ended_at,
      result: runResult(claim),
    });
  }
  return [...runs.values()];
}

export const attendedRun = (session: string): TraceRun => ({
  id: `run:${session}`,
  name: session,
  session_id: session,
  start: null,
  end: null,
  result: null,
});

/** API の呼び出しは、ビューがこの PR に割り当てたものだけを読んである。道具とサブエージェントの終わりだけを、ここで分ける */
export function eventsOfPull(
  events: readonly EventRow[],
  { works, pulls }: { works: readonly WorkRow[]; pulls: readonly MadeRow[] },
  { repository, pr }: { repository: string; pr: number },
): EventRow[] {
  const worksOf = Map.groupBy(works, (row) => row.session_id);
  const pullsOf = Map.groupBy(pulls, (row) => row.session_id);
  return events.filter((event) => {
    if (event.name === API_REQUEST) return true;
    const { session_id: session, at } = event;
    const found = pullAt(at, worksOf.get(session) ?? [], pullsOf.get(session) ?? []);
    return found?.pr === pr && found.repository.toLowerCase() === repository.toLowerCase();
  });
}

/** agent_id を付けて送る前の記録は、属性の名前からサブエージェントの分だと分かるだけで、どれかは分からない */
const MAIN = "main";
const UNKNOWN = "unknown";
const SUBAGENT = "subagent:";
const keyOf = (id: string): string => SUBAGENT + id;

function agentKey(event: EventRow): string {
  if (event.agent_id !== null) return keyOf(event.agent_id);
  return event.of_subagent === 1 ? UNKNOWN : MAIN;
}

/** 記録の無い費用を 0 にすると、かからなかったと読める。呼び出しが無ければ、かかっていないと分かるので 0 */
function costOf(calls: readonly { cost_usd: number | null }[]): number | null {
  const known = calls.flatMap(({ cost_usd: cost }) => (cost === null ? [] : [cost]));
  if (calls.length > 0 && known.length === 0) return null;
  return known.reduce((sum, cost) => sum + cost, 0);
}

/** いちばん多く呼んだモデル。同じ数なら名前の順（sessions.model と同じ） */
function modelOf(calls: readonly EventRow[]): string | null {
  const counts = new Map<string, number>();
  for (const { model } of calls) {
    if (model !== null) counts.set(model, (counts.get(model) ?? 0) + 1);
  }
  const [most] = [...counts].toSorted(([a, x], [b, y]) => y - x || (a < b ? -1 : 1));
  return most?.[0] ?? null;
}

const spanName = (key: string): string => {
  if (key === MAIN) return "main";
  return key === UNKNOWN ? "unknown-subagent" : "subagent";
};

const agentId = (run: TraceRun, key: string): string => `agent:${run.session_id}:${key}`;

/** 親のエージェント。無ければ本体（本体の親は回） */
function parentKey(key: string, events: readonly EventRow[]): string | null {
  if (key === MAIN) return null;
  const parent = events.find((event) => event.parent_agent_id !== null)?.parent_agent_id;
  const found = parent === undefined || parent === null ? MAIN : keyOf(parent);
  return found === key ? MAIN : found;
}

function agentSpan(run: TraceRun, key: string, events: readonly EventRow[]): AgentSpan {
  const calls = events.filter((event) => event.name === API_REQUEST);
  const parent = parentKey(key, events);
  return {
    id: agentId(run, key),
    parent_id: parent === null ? run.id : agentId(run, parent),
    kind: "agent",
    name: spanName(key),
    start: earliest(events),
    end: latest(events),
    result: null,
    role: key === MAIN ? "main" : "unknown",
    model: modelOf(calls),
    cost_usd: costOf(calls),
    ai_calls: calls.length,
    tool_calls: events.filter((event) => event.name === TOOL_RESULT).length,
  };
}

function toolResult(success: number | null): Result {
  if (success === null) return null;
  return success === 1 ? "success" : "failure";
}

function detailSpan(event: EventRow, parentId: string): TraceSpan {
  const isTool = event.name === TOOL_RESULT;
  return {
    id: `${isTool ? "tool" : "ai_call"}:${event.id}`,
    parent_id: parentId,
    kind: isTool ? "tool" : "ai_call",
    name: (isTool ? event.tool_name : event.model) ?? "unknown",
    start: startOf(event),
    end: event.at,
    result: isTool ? toolResult(event.success) : null,
  };
}

const isDetail = (event: EventRow): boolean =>
  event.name === API_REQUEST || event.name === TOOL_RESULT;

/** 親に名指しされただけで、この PR の分の記録が無いエージェントも、入れ子を保つために足す */
function agentsOf(events: readonly EventRow[]): Map<string, EventRow[]> {
  const agents = Map.groupBy(events, agentKey);
  if (events.length === 0) return agents;
  for (const key of [MAIN, ...[...agents].map(([own, rows]) => parentKey(own, rows))]) {
    if (key !== null && !agents.has(key)) agents.set(key, []);
  }
  return agents;
}

const wider = (
  pick: (...values: number[]) => number,
  a: number | null,
  b: number | null,
): number | null => (a === null || b === null ? (a ?? b) : pick(a, b));

/** /claim の前と /done の後にも記録があるので、回を、中のスパンが収まるまで広げる */
function runSpan(run: TraceRun, events: readonly EventRow[], isOpen: boolean): TraceSpan {
  return {
    id: run.id,
    parent_id: null,
    kind: "run",
    name: run.name,
    start: wider(Math.min, run.start, earliest(events)),
    end: isOpen ? null : wider(Math.max, run.end, latest(events)),
    result: run.result,
  };
}

/** 終わりの記録が無い自動の回は、まだ動いているかもしれない。人と進めた分は、終わりを知らせないので、最後の記録まで */
const isOpenRun = (run: TraceRun): boolean => run.start !== null && run.end === null;

export function runSpans(runs: readonly TraceRun[], events: readonly EventRow[]): TraceSpan[] {
  const bySession = Map.groupBy(events, (event) => event.session_id);
  return runs.flatMap((run) => {
    const own = run.session_id === null ? [] : (bySession.get(run.session_id) ?? []);
    const agents = [...agentsOf(own)];
    return [
      runSpan(run, own, isOpenRun(run)),
      ...agents.map(([key, rows]) => agentSpan(run, key, rows)),
      ...agents.flatMap(([key, rows]) =>
        rows.filter(isDetail).map((event) => detailSpan(event, agentId(run, key))),
      ),
    ];
  });
}

/** エージェントのスパンだけを足す（AI の呼び出しは、上限で落ちることがある）。呼び出しの記録が無ければ null */
export function totalCost(spans: readonly TraceSpan[]): number | null {
  const called = spans
    .filter((span) => span.kind === "agent")
    .filter((agent) => agent.ai_calls > 0);
  return called.length === 0 ? null : costOf(called);
}
