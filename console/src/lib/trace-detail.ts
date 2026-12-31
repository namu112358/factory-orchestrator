import type { Span } from "./trace-api.ts";
import { formatDuration, formatUsd, isEstimated } from "./trace-summary.ts";
import type { Node, Place } from "./trace-tree.ts";
import { formatTime } from "./words.ts";

type Agent = Extract<Span, { kind: "agent" }>;
type Item = readonly [title: string, value: string];

const NONE = "記録なし";
const usdOf = (usd: number | null): string => (usd === null ? NONE : formatUsd(usd));
export const titleOf = ({ kind, name }: Node): string => `${kind} ${name}`.trim();

/** 根拠の意味は、docs/design/worker.md の「POST /work」 */
const BASIS_WORDS: Readonly<Record<string, string>> = {
  named: "名指しした PR",
  "same-work": "申告した作業の中で作った PR",
  "later-work": "後の作業で作った PR（推定）",
  "time-only": "時刻だけで結んだ PR（推定）",
};

const ESTIMATE_WORDS: Readonly<Record<string, string>> = {
  time: "動いていた時刻で結んだ推定が入る",
  "time-shared": "同時に動いたものと等分した推定が入る",
};

const ROLE_WORDS: Record<Agent["role"], string | null> = {
  main: null,
  review: "手元のレビューの記録と、終わりの時刻が合う",
  unknown: "役目は記録なし（レビューしていないとは限らない）",
};

/** 0 回は、どのサブエージェントのものか分からない呼び出しがあるだけのことがある */
function callWords({ ai_calls: ai, tool_calls: tools, ...agent }: Agent): string {
  const isUnsure = agent.cost_usd === null || agent.cost_estimate !== null;
  const words = (count: number) => (count === 0 && isUnsure ? NONE : `${count} 回`);
  return `AI ${words(ai)}・道具 ${words(tools)}`;
}

function agentItems(agent: Agent, run: Span | undefined): Item[] {
  const { model, role, cost_usd: cost, cost_estimate: estimate } = agent;
  const grounds = [
    estimate !== null && (ESTIMATE_WORDS[estimate] ?? "推定が入る"),
    run !== undefined && isEstimated(run) && "この回は、PR への結び付けに推定が入る",
  ].filter((words) => words !== false);
  const duty = ROLE_WORDS[role];
  return [
    ["モデル", model ?? NONE],
    [cost !== null && grounds.length > 0 ? "費用（推定を含む）" : "費用", usdOf(cost)],
    ...grounds.map((words): Item => ["費用の根拠", words]),
    ["呼び出しの回数", callWords(agent)],
    ...(duty === null ? [] : [["役目の根拠", duty] as const]),
  ];
}

/** 自動の回は、回の記録で PR に結ぶので、根拠を持たない */
function ownItems(span: Span | null, run: Span | undefined): Item[] {
  if (span?.kind === "agent") return agentItems(span, run);
  const costs = span?.kind === "run" ? span.cost_basis : null;
  if (costs?.length === 0) return [["費用の根拠", NONE]];
  const words = (basis: string) => BASIS_WORDS[basis] ?? basis;
  return (costs ?? []).map((one) => ["費用の根拠", `${words(one.basis)}: ${usdOf(one.cost_usd)}`]);
}

/** 親を持つ種類なのに分からなければ「記録なし」。チェックの親は、同じ commit の push */
function parentItems({ node: { span }, ancestors }: Place): Item[] {
  // まとめた行は、記録にある親ではない
  const parent = ancestors.findLast((above) => above.span !== null);
  if (parent !== undefined) return [["親", titleOf(parent)]];
  return span?.kind === "check" || typeof span?.parent_id === "string" ? [["親", NONE]] : [];
}

/** その種類の行が持たない項目は、記録が欠けたと読ませないために、入れない */
export function itemsOf(place: Place): Item[] {
  const { span, start, end } = place.node;
  const run = place.ancestors.find((above) => above.span?.kind === "run")?.span ?? undefined;
  const length = start === null || end === null ? NONE : formatDuration(end - start);
  return [
    ["始まり", start === null ? NONE : formatTime(start)],
    // push の記録は時刻だけで、長さが無い
    ...(span?.kind === "push" ? [] : [["時間", length] as const]),
    ...ownItems(span, run),
    ...parentItems(place),
  ];
}
