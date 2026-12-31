import { cn } from "cn";
import { ChevronRightIcon } from "lucide-react";
import { type KeyboardEvent, memo, type MouseEvent, useCallback, useMemo, useState } from "react";

import type { Range } from "../lib/trace-axis.ts";
import { formatDuration } from "../lib/trace-summary.ts";
import { type Node, type Row, rowsOf } from "../lib/trace-tree.ts";
import { formatShortTime } from "../lib/words.ts";
import { AxisLines, AxisWords, TraceBar } from "./trace-bar.tsx";

/** 字下げ。これより深い行は、最後の幅にそろえる */
const INDENTS = ["pl-0", "pl-3", "pl-6", "pl-9", "pl-12", "pl-15"] as const;

/** 広い画面では、左に木、右に棒。狭い画面では、名前と時間の下に棒を置く */
const COLUMNS =
  "grid grid-cols-[minmax(0,1fr)_auto] @2xl/main:grid-cols-[minmax(0,5fr)_7rem_minmax(0,6fr)]";
/** 拡大で棒が消えても行の高さを変えないよう、棒の高さを空けておく */
const BAR_CELL = "col-span-2 min-h-3.5 px-2 font-normal @2xl/main:col-span-1";

function timeWords({ kind, start, end }: Node): string {
  if (start === null) return end === null ? "時刻の記録なし" : "始まりの記録なし";
  if (end === null) return "終了の記録なし";
  // push の記録は時刻だけで、長さが無い
  return kind === "push" ? formatShortTime(start) : formatDuration(end - start);
}

type Place = { rows: readonly Row[]; index: number; row: Row };
/** 移る先の行。開け閉めするなら toggle、詳細を出すなら select。何もしないなら null */
type Move = (place: Place) => number | "toggle" | "select" | null;

const unfold: Move = ({ row }) => (row.node.children.length > 0 ? "toggle" : null);
const toParent: Move = ({ rows, row }) =>
  row.parent === null ? null : rows.findIndex(({ node }) => node.id === row.parent);
const MOVES: ReadonlyMap<string, Move> = new Map<string, Move>([
  ["ArrowDown", ({ rows, index }) => Math.min(index + 1, rows.length - 1)],
  ["ArrowUp", ({ index }) => Math.max(index - 1, 0)],
  ["Home", () => 0],
  ["End", ({ rows }) => rows.length - 1],
  ["ArrowRight", (place) => (place.row.open ? place.index + 1 : unfold(place))],
  ["ArrowLeft", (place) => (place.row.open ? "toggle" : toParent(place))],
  ["Enter", () => "select"],
  [" ", () => "select"],
]);

/** Alt と矢印などは、ブラウザの操作に使う */
function moveFor(event: KeyboardEvent, rows: readonly Row[], index: number): ReturnType<Move> {
  const row = rows[index];
  const held = [event.altKey, event.ctrlKey, event.metaKey].includes(true);
  if (row === undefined || held) return null;
  return MOVES.get(event.key)?.({ rows, index, row }) ?? null;
}

/** キーでも、押したときと同じ所を通す */
function press(row: HTMLElement | undefined, what: "toggle" | "select"): void {
  (what === "select" ? row : row?.querySelector<HTMLElement>("[data-toggle]"))?.click();
}

type TreeProps = Readonly<{
  tree: readonly Node[];
  /** 絞り込みごとに違う文字 */
  scope: string;
  range: Range;
  selected: string | null;
  onSelect: (id: string) => void;
}>;

/** 開け閉めを絞り込みごとに分けて覚え、絞り込みを消したら元の開け閉めに戻す */
function useRows(tree: readonly Node[], scope: string) {
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  const rows = useMemo(
    () => rowsOf(tree, (id) => toggled.has(`${scope}:${id}`)),
    [tree, scope, toggled],
  );
  const toggle = useCallback(
    (id: string) => {
      const key = `${scope}:${id}`;
      setToggled((before) => {
        const after = new Set(before);
        if (!after.delete(key)) after.add(key);
        return after;
      });
    },
    [scope],
  );
  return { rows, toggle };
}

/** スパンの木。Tab で止まるのは 1 行だけで、中は矢印のキーで移る */
export function TraceTree({ tree, scope, range, selected, onSelect }: TreeProps) {
  const [focused, setFocused] = useState<string | null>(null);
  const { rows, toggle } = useRows(tree, scope);
  // 読み直しで行が消えても、Tab で入れるようにする
  const index = Math.max(
    rows.findIndex(({ node }) => node.id === focused),
    0,
  );
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const move = moveFor(event, rows, index);
    if (move === null) return;
    event.preventDefault();
    const shown = event.currentTarget.querySelectorAll<HTMLElement>("tbody > tr");
    if (typeof move === "number") shown[move]?.focus();
    else press(shown[index], move);
  };
  // 呼ぶ側で外すと、覚えた開け閉めが消える
  if (rows.length === 0) return null;
  return (
    <div className="relative border-t px-2 @2xl/main:px-4">
      <Backdrop range={range} />
      <table
        role="treegrid"
        aria-label="スパンの木"
        className="relative block text-xs"
        onKeyDown={onKeyDown}
      >
        <TraceHead range={range} />
        <tbody className="block">
          {rows.map((row, i) => (
            <TraceRow
              key={row.node.id}
              node={row.node}
              depth={row.depth}
              open={row.open}
              range={range}
              isStop={i === index}
              isSelected={row.node.id === selected}
              onSelect={onSelect}
              onToggle={toggle}
              onFocus={setFocused}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Backdrop({ range }: Readonly<{ range: Range }>) {
  return (
    <div className={cn("absolute inset-0 px-2 @2xl/main:px-4", COLUMNS)}>
      <div className="col-span-2 px-2 @2xl/main:col-span-1 @2xl/main:col-start-3">
        <AxisLines range={range} />
      </div>
    </div>
  );
}

function TraceHead({ range }: Readonly<{ range: Range }>) {
  return (
    <thead className="block border-b text-left text-muted-foreground">
      <tr className={cn("items-center", COLUMNS)}>
        <th className="px-2 py-1 font-normal">名前と結果</th>
        <th className="px-2 py-1 text-right font-normal">時間</th>
        <th aria-label="時刻の軸" className={BAR_CELL}>
          <AxisWords range={range} />
        </th>
      </tr>
    </thead>
  );
}

type RowProps = Readonly<{
  node: Node;
  depth: number;
  open: boolean;
  range: Range;
  isStop: boolean;
  isSelected: boolean;
  onSelect: (id: string) => void;
  onToggle: (id: string) => void;
  onFocus: (id: string) => void;
}>;

/** 行が 2,000 個あっても、変わった行だけを描き直す */
const TraceRow = memo(function TraceRow({ node, depth, open, ...props }: RowProps) {
  const { range, isStop, isSelected, onSelect, onToggle, onFocus } = props;
  const hasChildren = node.children.length > 0;
  return (
    <tr
      tabIndex={isStop ? 0 : -1}
      aria-level={depth + 1}
      aria-expanded={hasChildren ? open : undefined}
      aria-selected={isSelected}
      onFocus={() => onFocus(node.id)}
      onClick={() => onSelect(node.id)}
      className={cn(
        COLUMNS,
        "cursor-pointer items-center pb-1.5 outline-none @2xl/main:pb-0 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-selected:bg-primary/15",
        "@max-3xl/main:in-data-detail:scroll-mb-[45svh]",
      )}
    >
      <NameCell node={node} depth={depth} open={open} onToggle={onToggle} />
      <td className="px-2 text-right whitespace-nowrap tabular-nums">{timeWords(node)}</td>
      <td className={BAR_CELL}>
        <TraceBar node={node} range={range} />
      </td>
    </tr>
  );
});

type NameProps = Pick<RowProps, "node" | "depth" | "open" | "onToggle">;

function NameCell({ node, depth, open, onToggle }: NameProps) {
  const { id, kind, name, result, children } = node;
  const toggle = (event: MouseEvent) => {
    event.stopPropagation();
    onToggle(id);
  };
  return (
    <td title={`${kind} ${name}`.trim()} className="px-2">
      <div className={cn("flex min-h-7.5 items-center gap-1.5", INDENTS[depth] ?? INDENTS.at(-1))}>
        {/* 指で押せるように、印より広く受ける。キーボードと読み上げでは、行そのものを開け閉めする */}
        <span
          aria-hidden="true"
          data-toggle=""
          className={cn("-m-2 shrink-0 p-2", children.length === 0 && "invisible")}
          onClick={toggle}
        >
          <ChevronRightIcon className={cn("size-3.5", open && "rotate-90")} />
        </span>
        {/* 狭い幅で切ると、どのエージェントの何の役目かが読めないので、折り返す */}
        <span className="min-w-0 wrap-anywhere @2xl/main:truncate">
          {kind} <span className="text-muted-foreground">{name}</span>
        </span>
        {result !== null && <ResultWords {...result} />}
      </div>
    </td>
  );
}

function ResultWords({ words, bad }: Readonly<NonNullable<Node["result"]>>) {
  return <span className={cn("shrink-0", bad && "font-semibold text-destructive")}>{words}</span>;
}
