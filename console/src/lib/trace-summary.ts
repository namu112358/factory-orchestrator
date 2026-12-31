import type { Span, Trace } from "./trace-api.ts";

/** 時刻の記録が 1 つも無ければ null */
export function rangeOf(spans: readonly Pick<Span, "start" | "end">[]) {
  const times = spans.flatMap(({ start, end }) => [start, end]).filter((at) => at !== null);
  if (times.length === 0) return null;
  // 引数に広げると、スパンの多い PR でスタックがあふれる
  return {
    from: times.reduce((a, b) => Math.min(a, b), Number.POSITIVE_INFINITY),
    to: times.reduce((a, b) => Math.max(a, b), Number.NEGATIVE_INFINITY),
  };
}

/** どのサブエージェントのものか分からない呼び出しを、API が 1 つにまとめたもの（src/console/core/trace-agents.ts） */
export const UNKNOWN_SUBAGENT = "unknown-subagent";

/** 数えられる記録が無ければ null（いなかったとは読めない） */
function subagentsOf(spans: readonly Span[]): number | null {
  const agents = spans.filter((span) => span.kind === "agent");
  const known = agents.filter(({ role, name }) => role !== "main" && name !== UNKNOWN_SUBAGENT);
  if (known.length > 0) return known.length;
  return agents.length === 0 || agents.some(({ name }) => name === UNKNOWN_SUBAGENT) ? null : 0;
}

const ESTIMATED: ReadonlySet<string> = new Set(["later-work", "time-only"]);

/** 時刻だけで結んだ費用が、合計に入っているか（docs/design/worker.md の「POST /work」） */
export function isEstimated(span: Span): boolean {
  if (span.kind === "agent") return span.cost_estimate !== null;
  const costs = span.kind === "run" ? (span.cost_basis ?? []) : [];
  return costs.some(({ basis, cost_usd: cost }) => cost !== null && ESTIMATED.has(basis));
}

export const summaryOf = ({ spans }: Trace) => ({
  range: rangeOf(spans),
  subagents: subagentsOf(spans),
  failed: spans.filter(({ result }) => result === "failure" || result === "rejected").length,
  estimated: spans.some(isEstimated),
});

/** 0 でない費用を、0 ドルに見せない */
export const formatUsd = (usd: number): string =>
  usd > 0 && usd < 0.01 ? "$0.01 未満" : `$${usd.toFixed(2)}`;

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 1) return "1 秒未満";
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} 分` : `${Math.floor(minutes / 60)} 時間 ${minutes % 60} 分`;
}
