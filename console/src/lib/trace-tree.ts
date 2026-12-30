import type { Span, Trace } from "./trace-api.ts";

/** AI の呼び出しと道具を、エージェントごとに 1 行に畳んだもの */
type Calls = Omit<Span, "kind"> & { kind: "calls" };
type Node = Span | Calls;

export type Row = {
  node: Node;
  /** 1 から */
  level: number;
  /** 開け閉めできなければ null */
  open: boolean | null;
  /** 何番めのサブエージェントの分か（0 から。本体と、エージェントの外は null） */
  subagent: number | null;
};

const isDetail = ({ kind }: Span): boolean => kind === "ai_call" || kind === "tool";
export const isFailed = ({ result }: Pick<Span, "result">): boolean =>
  result === "failure" || result === "rejected";

type Range = { from: number; to: number };

/** 時刻の記録が 1 つも無ければ null */
export function rangeOf(spans: readonly Pick<Span, "start" | "end">[]): Range | null {
  const times = spans.flatMap(({ start, end }) => [start, end]).filter((at) => at !== null);
  if (times.length === 0) return null;
  // 引数に広げると、スパンの多い PR でスタックがあふれる
  return {
    from: times.reduce((a, b) => Math.min(a, b)),
    to: times.reduce((a, b) => Math.max(a, b)),
  };
}

function callsOf(agent: string, details: readonly Span[]): Calls {
  const range = rangeOf(details);
  return {
    id: `calls:${agent}`,
    parent_id: agent,
    kind: "calls",
    name: `AI の呼び出しと道具 ${details.length} 件`,
    start: range?.from ?? null,
    end: range?.to ?? null,
    result: details.some(isFailed) ? "failure" : null,
  };
}

/** 親が答えに無いスパンは、いちばん上に置く */
function childrenOf(spans: readonly Span[]): Map<string | null, Node[]> {
  const ids = new Set(spans.map(({ id }) => id));
  const parentOf = ({ parent_id: parent }: Span) =>
    parent !== null && ids.has(parent) ? parent : null;
  const children = new Map<string | null, Node[]>();
  for (const [parent, under] of Map.groupBy(spans, parentOf)) {
    const details = under.filter(isDetail);
    if (parent === null || details.length === 0) {
      children.set(parent, under);
      continue;
    }
    const calls = callsOf(parent, details);
    children.set(calls.id, details);
    children.set(parent, [calls, ...under.filter((span) => !isDetail(span))]);
  }
  return children;
}

const isSubagent = (span: Span): boolean => span.kind === "agent" && span.role !== "main";

/** 見えている行を、上から順に。toggled は、初めの開け閉めから替えた行（初めは、AI の呼び出しと道具だけを畳む） */
export function rowsOf(spans: readonly Span[], toggled: ReadonlySet<string>): Row[] {
  const children = childrenOf(spans);
  const subagents = new Map(spans.filter(isSubagent).map(({ id }, i) => [id, i]));
  const under = (parent: string | null, level: number, owner: number | null): Row[] =>
    (children.get(parent) ?? []).flatMap((node) => {
      const subagent = subagents.get(node.id) ?? owner;
      const open = children.has(node.id) ? (node.kind === "calls") === toggled.has(node.id) : null;
      const row = { node, level, open, subagent };
      return open === true ? [row, ...under(node.id, level + 1, subagent)] : [row];
    });
  return under(null, 1, null);
}

type Move = { to: number } | { toggle: Row } | null;

function inward(row: Row, at: number): Move {
  if (row.open === null) return null;
  return row.open ? { to: at + 1 } : { toggle: row };
}

function outward(row: Row, at: number, rows: readonly Row[]): Move {
  if (row.open === true) return { toggle: row };
  const parent = rows.findLastIndex(({ level }, i) => i < at && level < row.level);
  return parent === -1 ? null : { to: parent };
}

type Key = (row: Row, at: number, rows: readonly Row[]) => Move;

/** 木の決まった動き: 右で開いてから中へ、左で閉じてから親へ */
const KEYS: Readonly<Record<string, Key>> = {
  ArrowDown: (_row, at, rows) => ({ to: Math.min(at + 1, rows.length - 1) }),
  ArrowUp: (_row, at) => ({ to: Math.max(at - 1, 0) }),
  Home: () => ({ to: 0 }),
  End: (_row, _at, rows) => ({ to: rows.length - 1 }),
  ArrowRight: inward,
  ArrowLeft: outward,
};

export function moveOf(rows: readonly Row[], at: number, key: string): Move {
  const row = rows[at];
  return row === undefined ? null : (KEYS[key]?.(row, at, rows) ?? null);
}

const ESTIMATED: ReadonlySet<string> = new Set(["later-work", "time-only"]);

/** 時刻だけで結んだ費用が、合計に入っているか（docs/design/worker.md の「POST /work」） */
const isEstimated = (span: Span): boolean =>
  (span.kind === "agent" && span.cost_estimate !== null) ||
  (span.kind === "run" && (span.cost_basis ?? []).some(({ basis }) => ESTIMATED.has(basis)));

export function summaryOf({ spans, cost_usd: cost }: Trace) {
  const range = rangeOf(spans);
  return {
    range,
    subagents: spans.filter(isSubagent).length,
    failed: spans.filter(isFailed).length,
    cost: cost === null ? "記録なし" : `$${cost.toFixed(2)}`,
    estimated: cost !== null && spans.some(isEstimated),
  };
}

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 1) return "1 秒未満";
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} 分` : `${Math.floor(minutes / 60)} 時間 ${minutes % 60} 分`;
}
