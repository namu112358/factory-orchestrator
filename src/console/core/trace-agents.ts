import { type MadeRow, pullAt, type WorkRow } from "./trace-share.ts";
import { reviewers, type ReviewRow, shareByTime, type Verdict } from "./trace-subagents.ts";
/** 1 つの PR のトレースのうち、回・エージェント・AI の呼び出し・道具のスパン（docs/design/console.md の「PR のトレース」） */
import type { AgentSpan, BasisCost, Result, RunSpan, TraceSpan } from "./trace.ts";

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
  /** 人と進めたセッションの API の呼び出しを、この PR に結んだ根拠。ほかは null */
  basis: string | null;
};

/** 時刻の範囲と、エージェントを持つもの。人と進めた分はセッションが 1 つの回になる */
export type TraceRun = {
  id: string;
  name: string;
  session_id: string | null;
  start: number | null;
  end: number | null;
  result: Result;
  is_attended: boolean;
};

const API_REQUEST = "claude_code.api_request";
const TOOL_RESULT = "claude_code.tool_result";
const SUBAGENT_ENDED = "claude_code.subagent_completed";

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
  "researched",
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
      is_attended: false,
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
  is_attended: true,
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
/** 終わりの記録に agent_id が無いサブエージェント。1 つの終わりを 1 つと数える */
const NAMELESS = `${SUBAGENT}ended:`;

function agentKey(event: EventRow): string {
  if (event.agent_id !== null) return keyOf(event.agent_id);
  if (event.name === SUBAGENT_ENDED) return NAMELESS + event.id;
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

const agentId = (session: string | null, key: string): string => `agent:${session}:${key}`;

const endsOf = (events: readonly EventRow[]): EventRow[] =>
  events.filter((event) => event.name === SUBAGENT_ENDED);

/**
 * レビュー役だったエージェント（スパンの ID）と、その合否。events には、この PR の全部のセッションの、PR で分ける前の
 * 出来事を渡す（分けた後で数えると、同じ記録に合うものがほかにあったことを見落とす）
 */
export const reviewsOf = (
  events: readonly EventRow[],
  reviews: readonly ReviewRow[],
): Map<string, Verdict> =>
  reviewers(
    endsOf(events).map((event) => ({
      agent: agentId(event.session_id, agentKey(event)),
      at: event.at,
    })),
    reviews,
  );

/** 親のエージェント。無ければ本体（本体の親は回） */
function parentKey(key: string, events: readonly EventRow[]): string | null {
  if (key === MAIN) return null;
  const parent = events.find((event) => event.parent_agent_id !== null)?.parent_agent_id;
  const found = parent === undefined || parent === null ? MAIN : keyOf(parent);
  return found === key ? MAIN : found;
}

type Reviews = ReadonlyMap<string, Verdict>;
type Cost = Pick<AgentSpan, "cost_usd" | "cost_estimate">;

const callsOf = (events: readonly EventRow[]): EventRow[] =>
  events.filter((event) => event.name === API_REQUEST);

/** agent_id の無い呼び出しの費用だけを、時刻で移す。呼び出しそのものは、等分したものをどちらの下にも置けないので動かさない */
function costsOf(agents: ReadonlyMap<string, readonly EventRow[]>): (key: string) => Cost {
  const ran = endsOf([...agents.values()].flat()).map((event) => ({
    agent: agentKey(event),
    start: startOf(event),
    end: event.at,
  }));
  const { shares, left } = shareByTime(callsOf(agents.get(UNKNOWN) ?? []), ran);
  return (key) => {
    const own = costOf(key === UNKNOWN ? left : callsOf(agents.get(key) ?? []));
    const share = shares.get(key);
    if (share !== undefined) {
      return { cost_usd: (own ?? 0) + share.cost_usd, cost_estimate: share.estimate };
    }
    // どの呼び出しがこのサブエージェントのものか分からないので、かからなかったとは言えない
    return { cost_usd: key.startsWith(NAMELESS) ? null : own, cost_estimate: null };
  };
}

function roleOf(key: string, verdict: Verdict | undefined): Pick<AgentSpan, "role" | "result"> {
  if (key === MAIN) return { role: "main", result: null };
  if (verdict === undefined) return { role: "unknown", result: null };
  return { role: "review", result: verdict === "stop" ? "rejected" : "success" };
}

function agentSpan(
  run: TraceRun,
  key: string,
  { events, cost, reviews }: { events: readonly EventRow[]; cost: Cost; reviews: Reviews },
): AgentSpan {
  const calls = callsOf(events);
  const parent = parentKey(key, events);
  const id = agentId(run.session_id, key);
  return {
    id,
    parent_id: parent === null ? run.id : agentId(run.session_id, parent),
    kind: "agent",
    name: spanName(key),
    start: earliest(events),
    end: latest(events),
    ...roleOf(key, reviews.get(id)),
    model: modelOf(calls),
    ...cost,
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

function basisCosts(events: readonly EventRow[]): BasisCost[] {
  const byBasis = Map.groupBy(callsOf(events), (call) => call.basis);
  return [...byBasis].flatMap(([basis, calls]) =>
    basis === null ? [] : [{ basis, cost_usd: costOf(calls) }],
  );
}

/** /claim の前と /done の後にも記録があるので、回を、中のスパンが収まるまで広げる */
function runSpan(run: TraceRun, events: readonly EventRow[], isOpen: boolean): RunSpan {
  return {
    id: run.id,
    parent_id: null,
    kind: "run",
    name: run.name,
    start: wider(Math.min, run.start, earliest(events)),
    end: isOpen ? null : wider(Math.max, run.end, latest(events)),
    result: run.result,
    cost_basis: run.is_attended ? basisCosts(events) : null,
  };
}

/** 終わりの記録が無い自動の回は、まだ動いているかもしれない。人と進めた分は、終わりを知らせないので、最後の記録まで */
const isOpenRun = (run: TraceRun): boolean => run.start !== null && run.end === null;

export function runSpans(
  runs: readonly TraceRun[],
  events: readonly EventRow[],
  reviews: Reviews = new Map(),
): TraceSpan[] {
  const bySession = Map.groupBy(events, (event) => event.session_id);
  return runs.flatMap((run) => {
    const own = run.session_id === null ? [] : (bySession.get(run.session_id) ?? []);
    const byAgent = agentsOf(own);
    const costFor = costsOf(byAgent);
    const agents = [...byAgent];
    return [
      runSpan(run, own, isOpenRun(run)),
      ...agents.map(([key, rows]) =>
        agentSpan(run, key, { events: rows, cost: costFor(key), reviews }),
      ),
      ...agents.flatMap(([key, rows]) =>
        rows.filter(isDetail).map((event) => detailSpan(event, agentId(run.session_id, key))),
      ),
    ];
  });
}

/** エージェントのスパンだけを足す（AI の呼び出しは、上限で落ちることがある）。呼び出しの記録が無ければ null */
export function totalCost(spans: readonly TraceSpan[]): number | null {
  const called = spans
    .filter((span) => span.kind === "agent")
    .filter((agent) => agent.ai_calls > 0 || agent.cost_estimate !== null);
  return called.length === 0 ? null : costOf(called);
}
