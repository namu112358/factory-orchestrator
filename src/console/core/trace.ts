/** 1 つの PR のトレースの、スパンの形と組み立て（docs/design/console.md の「PR のトレース」） */
import * as v from "valibot";

const prSchema = v.pipe(v.string(), v.regex(/^[1-9]\d{0,9}$/u), v.transform(Number));

export function parsePr(asked: string | null): number | null {
  const read = v.safeParse(prSchema, asked);
  return read.success ? read.output : null;
}

/** rejected: push の前に手元で止めた。null: 成否が無いか、分からない */
export type Result = "success" | "failure" | "rejected" | null;

/** start の null は、記録が無い。end の null は、まだ終わっていないか、記録が無い */
type Common = {
  id: string;
  parent_id: string | null;
  name: string;
  start: number | null;
  end: number | null;
  result: Result;
};

/**
 * 費用と回数は、自分の呼び出しの分だけ（子のエージェントの分を含めない）。上限で落ちた分も入る。
 * cost_estimate: 費用に、時刻で結んだ推定（time）か、同時に動いたものと等分した推定（time-shared）が入っている。無ければ null
 */
export type AgentSpan = Common & {
  kind: "agent";
  role: "main" | "review" | "unknown";
  model: string | null;
  cost_usd: number | null;
  cost_estimate: "time" | "time-shared" | null;
  ai_calls: number;
  tool_calls: number;
};

/** basis の値は、費用のビュー session_requests の列のまま（意味は docs/design/worker.md の「POST /work」） */
export type BasisCost = { basis: string; cost_usd: number | null };

/** cost_basis: 人と進めたセッションの費用を、PR に結んだ根拠ごとに分けたもの。自動の回は、回の記録で結ぶので null */
export type RunSpan = Common & { kind: "run"; cost_basis: BasisCost[] | null };

export type TraceSpan =
  | AgentSpan
  | RunSpan
  | (Common & {
      kind: "ai_call" | "tool" | "local_check" | "push" | "check" | "queue";
    });

export type LocalCheckRow = {
  clone: string;
  name: string;
  verdict: "stop" | "pass";
  duration_ms: number;
  at: number;
};
export type PushRow = { sha: string; at: number };
export type CheckRow = {
  id: number;
  sha: string | null;
  name: string;
  conclusion: string | null;
  started_at: number | null;
  completed_at: number | null;
};
export type QueueRow = { action: "labeled" | "unlabeled"; at: number };

/** merged_at・closed_at は、その時刻の無い PR では null */
export type PullTimes = {
  opened_at: number | null;
  merged_at: number | null;
  closed_at: number | null;
};

const localCheckSpan = (row: LocalCheckRow): TraceSpan => ({
  id: `local_check:${row.clone}:${row.at}:${row.name}`,
  parent_id: null,
  kind: "local_check",
  name: row.name,
  start: row.at - row.duration_ms,
  end: row.at,
  result: row.verdict === "stop" ? "rejected" : "success",
});

const pushId = (sha: string): string => `push:${sha}`;

const pushSpan = (row: PushRow): TraceSpan => ({
  id: pushId(row.sha),
  parent_id: null,
  kind: "push",
  name: row.sha,
  start: row.at,
  end: row.at,
  result: null,
});

const FAILED: ReadonlySet<string | null> = new Set(["failure", "timed_out", "startup_failure"]);

function resultOf(conclusion: string | null): Result {
  if (conclusion === "success") return "success";
  return FAILED.has(conclusion) ? "failure" : null;
}

const checkSpan = (row: CheckRow, pushed: ReadonlySet<string>): TraceSpan => ({
  id: `check:${row.id}`,
  parent_id: row.sha !== null && pushed.has(row.sha) ? pushId(row.sha) : null,
  kind: "check",
  name: row.name,
  start: row.started_at,
  end: row.completed_at,
  result: resultOf(row.conclusion),
});

const queueSpan = (start: number, end: number | null, result: Result): TraceSpan => ({
  id: `queue:${start}`,
  parent_id: null,
  kind: "queue",
  name: "queued",
  start,
  end,
  result,
});

/** rows は時刻の順。マージの列は、マージした後にラベルを外すので、外れる前にマージした回だけが成功 */
function queueSpans(rows: readonly QueueRow[], pull: PullTimes): TraceSpan[] {
  const spans: TraceSpan[] = [];
  let entered: number | null = null;
  for (const { action, at } of rows) {
    if (action === "labeled") {
      entered ??= at;
    } else if (entered !== null) {
      spans.push(queueSpan(entered, at, null));
      entered = null;
    }
  }
  if (entered !== null) {
    const result = pull.merged_at === null ? null : "success";
    spans.push(queueSpan(entered, pull.merged_at ?? pull.closed_at, result));
  }
  return spans;
}

const orderOf = (span: TraceSpan): number => span.start ?? span.end ?? Infinity;

const byTime = (a: TraceSpan, b: TraceSpan): number => {
  const [x, y] = [orderOf(a), orderOf(b)];
  return x === y ? 0 : x - y;
};

/** 1 回の答えに入れるスパンの数の上限（実測でなく目安） */
const MAX_SPANS = 2000;

const isDetail = ({ kind }: TraceSpan): boolean => kind === "ai_call" || kind === "tool";

/** 流れと費用を担うスパンは残し、AI の呼び出しと道具だけを、新しいほうから落とす。spans は始まりの順 */
export function capped(
  spans: readonly TraceSpan[],
  max: number = MAX_SPANS,
): { spans: TraceSpan[]; dropped: number } {
  const details = spans.filter(isDetail).length;
  const room = Math.max(max - (spans.length - details), 0);
  let kept = 0;
  const left = spans.filter((span) => !isDetail(span) || (kept += 1) <= room);
  return { spans: left, dropped: spans.length - left.length };
}

/** 始まりの順に並べる。始まりの記録が無いものは、終わりの時刻に置く。始まりが同じなら、渡した順（回・エージェント・その中身）のまま */
export function traceOf(
  rows: {
    runs?: readonly TraceSpan[];
    localChecks: readonly LocalCheckRow[];
    pushes: readonly PushRow[];
    checks: readonly CheckRow[];
    queue: readonly QueueRow[];
  },
  pull: PullTimes,
): TraceSpan[] {
  const pushed = new Set(rows.pushes.map((row) => row.sha));
  return [
    ...(rows.runs ?? []),
    ...rows.localChecks.map(localCheckSpan),
    ...rows.pushes.map(pushSpan),
    ...rows.checks.map((row) => checkSpan(row, pushed)),
    ...queueSpans(rows.queue, pull),
  ].toSorted(byTime);
}
