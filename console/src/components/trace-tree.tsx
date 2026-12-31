import { cn } from "cn";
import { ChevronRightIcon } from "lucide-react";
import { type KeyboardEvent, memo, useCallback, useMemo, useState } from "react";

import type { Span } from "../lib/trace-api.ts";
import { formatDuration } from "../lib/trace-summary.ts";
import { type Node, type Row, rowsOf, treeOf } from "../lib/trace-tree.ts";
import { formatShortTime } from "../lib/words.ts";

/** 字下げ。これより深い行は、最後の幅にそろえる */
const INDENTS = ["pl-0", "pl-3", "pl-6", "pl-9", "pl-12", "pl-15"] as const;

function timeWords({ kind, start, end }: Node): string {
  if (start === null) return end === null ? "時刻の記録なし" : "始まりの記録なし";
  if (end === null) return "終了の記録なし";
  // push の記録は時刻だけで、長さが無い
  return kind === "push" ? formatShortTime(start) : formatDuration(end - start);
}

type Place = { rows: readonly Row[]; index: number; row: Row };
/** 移る先の行。開け閉めするなら toggle。何もしないなら null */
type Move = (place: Place) => number | "toggle" | null;

const press: Move = ({ row }) => (row.node.children.length > 0 ? "toggle" : null);
const toParent: Move = ({ rows, row }) =>
  row.parent === null ? null : rows.findIndex(({ node }) => node.id === row.parent);
const MOVES: ReadonlyMap<string, Move> = new Map<string, Move>([
  ["ArrowDown", ({ rows, index }) => Math.min(index + 1, rows.length - 1)],
  ["ArrowUp", ({ index }) => Math.max(index - 1, 0)],
  ["Home", () => 0],
  ["End", ({ rows }) => rows.length - 1],
  ["ArrowRight", (place) => (place.row.open ? place.index + 1 : press(place))],
  ["ArrowLeft", (place) => (place.row.open ? "toggle" : toParent(place))],
  ["Enter", press],
  [" ", press],
]);

/** Alt と矢印などは、ブラウザの操作に使う */
function moveFor(event: KeyboardEvent, rows: readonly Row[], index: number): ReturnType<Move> {
  const row = rows[index];
  const held = [event.altKey, event.ctrlKey, event.metaKey].includes(true);
  if (row === undefined || held) return null;
  return MOVES.get(event.key)?.({ rows, index, row }) ?? null;
}

/** スパンの木。Tab で止まるのは 1 行だけで、中は矢印のキーで移る */
export function TraceTree({ spans }: Readonly<{ spans: readonly Span[] }>) {
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  const [focused, setFocused] = useState<string | null>(null);
  const tree = useMemo(() => treeOf(spans), [spans]);
  const rows = useMemo(() => rowsOf(tree, toggled), [tree, toggled]);
  const toggle = useCallback((id: string) => {
    setToggled((before) => {
      const after = new Set(before);
      if (!after.delete(id)) after.add(id);
      return after;
    });
  }, []);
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
    // 開け閉めも、押したときと同じ所を通す
    if (move === "toggle") shown[index]?.click();
    else shown[move]?.focus();
  };
  return (
    <div className="border-t px-2 @2xl/main:px-4">
      <table
        role="treegrid"
        aria-label="スパンの木"
        className="w-full text-xs"
        onKeyDown={onKeyDown}
      >
        <thead className="border-b text-left text-muted-foreground">
          <tr>
            <th className="px-2 py-1 font-normal">名前と結果</th>
            <th className="px-2 py-1 font-normal">時間</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <TraceRow
              key={row.node.id}
              node={row.node}
              depth={row.depth}
              open={row.open}
              isStop={i === index}
              onToggle={toggle}
              onFocus={setFocused}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

type RowProps = Readonly<{
  node: Node;
  depth: number;
  open: boolean;
  isStop: boolean;
  onToggle: (id: string) => void;
  onFocus: (id: string) => void;
}>;

/** 行が 2,000 個あっても、変わった行だけを描き直す */
const TraceRow = memo(function TraceRow({ node, depth, open, ...props }: RowProps) {
  const { isStop, onToggle, onFocus } = props;
  const hasChildren = node.children.length > 0;
  return (
    <tr
      tabIndex={isStop ? 0 : -1}
      aria-level={depth + 1}
      aria-expanded={hasChildren ? open : undefined}
      onFocus={() => onFocus(node.id)}
      onClick={hasChildren ? () => onToggle(node.id) : undefined}
      className={cn(
        "outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        hasChildren && "cursor-pointer",
      )}
    >
      <NameCell node={node} depth={depth} open={open} />
      <td className="px-2 text-right whitespace-nowrap tabular-nums">{timeWords(node)}</td>
    </tr>
  );
});

function NameCell({ node, depth, open }: Pick<RowProps, "node" | "depth" | "open">) {
  const { kind, name, result, children } = node;
  return (
    // max-w-0 が無いと、長い名前が列を押し広げて、横にはみ出す
    <td title={`${kind} ${name}`.trim()} className="w-full max-w-0 px-2">
      <div className={cn("flex min-h-7.5 items-center gap-1.5", INDENTS[depth] ?? INDENTS.at(-1))}>
        <ChevronRightIcon
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0",
            open && "rotate-90",
            children.length === 0 && "invisible",
          )}
        />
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
