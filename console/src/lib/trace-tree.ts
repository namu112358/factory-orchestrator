import type { Span } from "./trace-api.ts";
import { rangeOf, UNKNOWN_SUBAGENT } from "./trace-summary.ts";
import { JOB_WORDS } from "./words.ts";

/** 棒の色を分ける組。plain は、だれのものとも言えないもの */
export type Lane = "plain" | "main" | (typeof SUBAGENT_LANES)[number] | "local" | "check" | "queue";
export type Node = {
  id: string;
  /** 何の行か */
  kind: string;
  name: string;
  lane: Lane;
  result: { words: string; bad: boolean } | null;
  start: number | null;
  end: number | null;
  /** はじめは畳んでおく */
  folded: boolean;
  children: readonly Node[];
  /** まとめた行には無い */
  span: Span | null;
};
export type Row = { node: Node; depth: number; parent: string | null; open: boolean };

/** 色は繰り返す。3 つより増やすと、色覚によって見分けにくい（番号は行に文字で出る） */
const SUBAGENT_LANES = ["sub1", "sub2", "sub3"] as const;

type Agent = Extract<Span, { kind: "agent" }>;
type Words = Pick<Node, "kind" | "name">;

const isDetail = ({ kind }: Span): boolean => kind === "ai_call" || kind === "tool";
/** API は、名前の記録が無いものを unknown にする */
const named = (name: string): string => (name === "unknown" ? "名前は記録なし" : name);

function resultOf({ kind, result }: Span): Node["result"] {
  if (result === null) return null;
  if (result === "failure") return { words: "失敗", bad: true };
  if (result === "rejected") return { words: "差し戻し", bad: true };
  return { words: kind === "agent" || kind === "local_check" ? "合格" : "成功", bad: false };
}

/** order は、始まりの順の番号。どのサブエージェントのものか分からない分には無い */
function agentWords({ role, model, name }: Agent, order: number | undefined): Words {
  const own = { name: model ?? "" };
  if (role === "main") return { ...own, kind: "本体" };
  if (name === UNKNOWN_SUBAGENT || order === undefined) {
    return { ...own, kind: "どのサブエージェントか記録なし" };
  }
  const duty = role === "review" ? "レビュー" : "役目は記録なし";
  return { ...own, kind: `サブエージェント ${order}（${duty}）` };
}

const KINDS: Record<Exclude<Span["kind"], "agent">, string> = {
  run: "回",
  ai_call: "AI の呼び出し",
  tool: "道具",
  local_check: "ローカルの検査",
  push: "push",
  check: "GitHub のチェック",
  queue: "マージの列",
};

/** 人と進めた回の名前は、セッションの ID なので出さない */
const runName = ({ name, cost_basis: basis }: Extract<Span, { kind: "run" }>): string =>
  basis === null ? (JOB_WORDS[name] ?? named(name)) : "人と進めたセッション";

function nameOf(span: Exclude<Span, Agent>): string {
  if (span.kind === "run") return runName(span);
  if (span.kind === "queue") return "";
  return span.kind === "push" ? span.name.slice(0, 7) : named(span.name);
}

const wordsOf = (span: Span, order: number | undefined): Words =>
  span.kind === "agent" ? agentWords(span, order) : { kind: KINDS[span.kind], name: nameOf(span) };

const LANES: Partial<Record<Span["kind"], Lane>> = {
  local_check: "local",
  check: "check",
  queue: "queue",
};

function agentLane({ role }: Agent, order: number | undefined): Lane {
  if (role === "main") return "main";
  // どのサブエージェントか分からない分には、番号が無い
  return order === undefined
    ? "plain"
    : (SUBAGENT_LANES[(order - 1) % SUBAGENT_LANES.length] ?? "plain");
}

/** AI の呼び出しと道具は、動かしたエージェントの色にする */
function laneOf(span: Span, order: number | undefined, above: Lane): Lane {
  if (span.kind === "agent") return agentLane(span, order);
  return isDetail(span) ? above : (LANES[span.kind] ?? "plain");
}

/** エージェントの行ごと畳むと、下のサブエージェントまで隠れるので、AI の呼び出しと道具だけの行を挟む */
function detailGroup(parent: string, lane: Lane, children: readonly Node[]): Node[] {
  if (children.length === 0) return [];
  const range = rangeOf(children);
  // 1 つでも欠けていれば、全体の端は分からない
  const lacks = (edge: "start" | "end") => children.some((child) => child[edge] === null);
  const failed = children.filter(({ result }) => result?.bad === true).length;
  return [
    {
      id: `details:${parent}`,
      kind: "AI の呼び出しと道具",
      name: `${children.length} 件`,
      lane,
      result: failed === 0 ? null : { words: `失敗 ${failed} 件`, bad: true },
      start: lacks("start") ? null : (range?.from ?? null),
      end: lacks("end") ? null : (range?.to ?? null),
      folded: true,
      children,
      span: null,
    },
  ];
}

/** spans は始まりの順（API の答えのまま）。親の記録が無いスパンは、いちばん上に置く */
export function treeOf(spans: readonly Span[]): Node[] {
  const ids = new Set(spans.map(({ id }) => id));
  const under = Map.groupBy(spans, ({ parent_id: parent }) =>
    parent !== null && ids.has(parent) ? parent : null,
  );
  const subagents = spans.filter(
    (span) => span.kind === "agent" && span.role !== "main" && span.name !== UNKNOWN_SUBAGENT,
  );
  const orders = new Map(subagents.map(({ id }, i) => [id, i + 1]));
  const nodeOf = (span: Span, above: Lane): Node => {
    const { id, start, end } = span;
    const words = wordsOf(span, orders.get(id));
    const lane = laneOf(span, orders.get(id), above);
    const below = (under.get(id) ?? []).map((child) => ({
      detail: isDetail(child),
      node: nodeOf(child, lane),
    }));
    const details = below.filter(({ detail }) => detail).map(({ node }) => node);
    const others = below.filter(({ detail }) => !detail).map(({ node }) => node);
    const children = [...detailGroup(id, lane, details), ...others];
    return {
      id,
      ...words,
      lane,
      result: resultOf(span),
      start,
      end,
      folded: false,
      children,
      span,
    };
  };
  return (under.get(null) ?? []).map((span) => nodeOf(span, "plain"));
}

/** まとめた行を除いた、全部のスパン（木の順） */
export const spanNodesOf = (nodes: readonly Node[]): Node[] =>
  nodes.flatMap((node) => [...(node.folded ? [] : [node]), ...spanNodesOf(node.children)]);

export type Place = { node: Node; ancestors: readonly Node[] };

/** ancestors は根から順。読み直しで消えた行なら null */
export function placeOf(
  nodes: readonly Node[],
  id: string | null,
  ancestors: readonly Node[] = [],
): Place | null {
  for (const node of nodes) {
    const found =
      node.id === id ? { node, ancestors } : placeOf(node.children, id, [...ancestors, node]);
    if (found !== null) return found;
  }
  return null;
}

export type Filter = Readonly<{ word: string; badOnly: boolean }>;
type Hit = (node: Node) => boolean;

/** 絞り込んでいなければ null */
export function hitOf({ word, badOnly }: Filter): Hit | null {
  const asked = word.trim().toLowerCase();
  if (asked === "" && !badOnly) return null;
  return ({ span, kind, name, result }) =>
    // まとめた行の「失敗 N 件」や件数に当てると、中の当たらない行だけのまとめが残る
    span !== null &&
    `${kind} ${name}`.toLowerCase().includes(asked) &&
    (!badOnly || result?.bad === true);
}

/** 当たった行と、根までの親だけの木。当たりが見えるように、親は開いておく */
export const filterTree = (nodes: readonly Node[], hit: Hit): Node[] =>
  nodes.flatMap((node) => {
    const children = filterTree(node.children, hit);
    return children.length > 0 || hit(node) ? [{ ...node, folded: false, children }] : [];
  });

/** 見えている行。isToggled は、はじめの開け閉めから変えた行か */
export function rowsOf(nodes: readonly Node[], isToggled: (id: string) => boolean): Row[] {
  const visit = (list: readonly Node[], depth: number, parent: string | null): Row[] =>
    list.flatMap((node) => {
      const open = node.children.length > 0 && node.folded === isToggled(node.id);
      const row = { node, depth, parent, open };
      return open ? [row, ...visit(node.children, depth + 1, node.id)] : [row];
    });
  return visit(nodes, 0, null);
}
