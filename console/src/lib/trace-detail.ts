import type { Span } from "./trace-api.ts";
import { formatDuration, formatUsd, isEstimated, UNKNOWN_SUBAGENT } from "./trace-summary.ts";
import type { Node, Place } from "./trace-tree.ts";
import { formatTime } from "./words.ts";

type Agent = Extract<Span, { kind: "agent" }>;
type Run = Extract<Span, { kind: "run" }>;
type Item = readonly [title: string, value: string];

const NONE = "記録なし";
const orNone = <T>(value: T | null, words: (value: T) => string): string =>
  value === null ? NONE : words(value);
const usdOf = (usd: number | null): string => orNone(usd, formatUsd);
const when = <T>(shown: boolean, item: T): T[] => (shown ? [item] : []);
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

const ROLE_ITEMS: Record<Agent["role"], readonly Item[]> = {
  main: [],
  review: [["役目の根拠", "手元のレビューの記録と、終わりの時刻が合う"]],
  unknown: [["役目の根拠", "役目は記録なし（レビューしていないとは限らない）"]],
};

const isUnsure = (agent: Agent): boolean => agent.cost_usd === null || isEstimated(agent);

/** 0 回は、どのサブエージェントのものか分からない呼び出しがあるだけのことがある */
function callWords(agent: Agent): string {
  const words = (count: number) => (count === 0 && isUnsure(agent) ? NONE : `${count} 回`);
  return `AI ${words(agent.ai_calls)}・道具 ${words(agent.tool_calls)}`;
}

function groundsOf({ name, cost_estimate: estimate }: Agent, isLinkEstimated: boolean): string[] {
  return [
    ...when(estimate !== null, ESTIMATE_WORDS[estimate ?? ""] ?? "推定が入る"),
    // API は費用だけを移し、呼び出しの回数は残すので、書かないと、かからなかったと読める
    ...when(
      name === UNKNOWN_SUBAGENT,
      "時刻で結べた分は含まない（それぞれのサブエージェントの費用に入る）",
    ),
    ...when(isLinkEstimated, "この回は、PR への結び付けに推定が入る"),
  ];
}

function agentItems(agent: Agent, isLinkEstimated: boolean): Item[] {
  const { model, role, cost_usd: cost } = agent;
  const hasEstimate = cost !== null && (isLinkEstimated || isEstimated(agent));
  return [
    ["モデル", model ?? NONE],
    [hasEstimate ? "費用（推定を含む）" : "費用", usdOf(cost)],
    ...groundsOf(agent, isLinkEstimated).map((words): Item => ["費用の根拠", words]),
    ["呼び出しの回数", callWords(agent)],
    ...ROLE_ITEMS[role],
  ];
}

function basisItems(costs: NonNullable<Run["cost_basis"]>): Item[] {
  if (costs.length === 0) return [["費用の根拠", NONE]];
  const words = (basis: string) => BASIS_WORDS[basis] ?? basis;
  return costs.map((one) => ["費用の根拠", `${words(one.basis)}: ${usdOf(one.cost_usd)}`]);
}

const isEstimatedRun = ({ span }: Node): boolean => span?.kind === "run" && isEstimated(span);

/** 自動の回は、回の記録で PR に結ぶので、根拠を持たない */
function ownItems({ node: { span }, ancestors }: Place): Item[] {
  if (span?.kind === "agent") return agentItems(span, ancestors.some(isEstimatedRun));
  return span?.kind === "run" && span.cost_basis !== null ? basisItems(span.cost_basis) : [];
}

/** 親を持つ種類なのに分からなければ「記録なし」。チェックの親は、同じ commit の push */
function parentItems({ node: { span }, ancestors }: Place): Item[] {
  // まとめた行は、記録にある親ではない
  const parent = ancestors.findLast((above) => above.span !== null);
  if (parent !== undefined) return [["親", titleOf(parent)]];
  return span?.kind === "check" || typeof span?.parent_id === "string" ? [["親", NONE]] : [];
}

const lengthOf = ({ start, end }: Node): string =>
  start === null || end === null ? NONE : formatDuration(end - start);

/** その種類の行が持たない項目は、記録が欠けたと読ませないために、入れない */
export function itemsOf(place: Place): Item[] {
  const { node } = place;
  return [
    ["始まり", orNone(node.start, formatTime)],
    // push の記録は時刻だけで、長さが無い
    ...when<Item>(node.span?.kind !== "push", ["時間", lengthOf(node)]),
    ...ownItems(place),
    ...parentItems(place),
  ];
}
