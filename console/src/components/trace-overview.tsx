import { ChevronLeftIcon, ChevronRightIcon, ZoomInIcon, ZoomOutIcon } from "lucide-react";
import { memo, type PointerEvent, useMemo, useState } from "react";

import { fitTo, markOf, type Period, periodOf } from "../lib/trace-axis.ts";
import { type Node, spanNodesOf } from "../lib/trace-tree.ts";
import { formatTime } from "../lib/words.ts";
import { FILLS, percent } from "./trace-bar.tsx";
import { Button } from "./ui/button.tsx";

type Props = Readonly<{
  tree: readonly Node[];
  whole: Period;
  shown: Period;
  /** null は全体 */
  onZoom: (period: Period | null) => void;
}>;

export function TraceOverview({ tree, whole, shown, onZoom }: Props) {
  return (
    <div className="grid gap-2 border-t px-4 pt-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="status" className="text-muted-foreground tabular-nums">
          {formatTime(shown.from)} 〜 {formatTime(shown.to)}
        </p>
        <ZoomButtons whole={whole} shown={shown} onZoom={onZoom} />
      </div>
      <Strip tree={tree} whole={whole} shown={shown} onZoom={onZoom} />
    </div>
  );
}

/** なぞれない人のための、同じ操作 */
function ZoomButtons({ whole, shown, onZoom }: Omit<Props, "tree">) {
  const { from, to } = shown;
  const length = to - from;
  const isWhole = length >= whole.to - whole.from;
  const inner = fitTo(whole, { from: from + length / 4, to: to - length / 4 });
  const canZoomIn = inner !== null && inner.to - inner.from < length;
  const outer = fitTo(whole, { from: from - length / 2, to: to + length / 2 });
  const slide = (by: number) => fitTo(whole, { from: from + by, to: to + by });
  const icons = [
    ["拡大", ZoomInIcon, !canZoomIn, inner],
    ["縮小", ZoomOutIcon, isWhole, outer],
    ["左へ", ChevronLeftIcon, from <= whole.from, slide(-length / 2)],
    ["右へ", ChevronRightIcon, to >= whole.to, slide(length / 2)],
  ] as const;
  // 押した後に押せなくなっても、キーボードの位置を失わないよう、disabled 属性を使わない
  const common = {
    variant: "outline",
    className: "aria-disabled:opacity-50",
    focusableWhenDisabled: true,
  } as const;
  return (
    <div role="group" aria-label="表示する区間" className="flex items-center gap-1">
      {icons.map(([label, Icon, disabled, next]) => (
        <Button
          key={label}
          {...common}
          size="icon-sm"
          aria-label={label}
          title={label}
          disabled={disabled}
          onClick={() => onZoom(next)}
        >
          <Icon aria-hidden="true" />
        </Button>
      ))}
      <Button {...common} size="sm" disabled={isWhole} onClick={() => onZoom(null)}>
        全体に戻す
      </Button>
    </div>
  );
}

/** 押しただけで動かしていないとみなす幅（px） */
const TAP = 4;
/** 図の左端を 0、右端を 1 とした位置 */
type Drag = { from: number; to: number };
type StripEvent = PointerEvent<SVGSVGElement>;

function shareOf({ clientX, currentTarget }: StripEvent): number {
  const { left, width } = currentTarget.getBoundingClientRect();
  return Math.min(Math.max((clientX - left) / Math.max(width, 1), 0), 1);
}

/** 2 本めの指は、なぞる操作に入れない */
const primary = (handle: (event: StripEvent) => void) => (event: StripEvent) => {
  if (event.isPrimary) handle(event);
};

function useDrag(onDrop: (drag: Drag) => void) {
  const [drag, setDrag] = useState<Drag | null>(null);
  const onPointerDown = primary((event) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const at = shareOf(event);
    setDrag({ from: at, to: at });
  });
  const onPointerMove = primary((event) => {
    const to = shareOf(event);
    setDrag((before) => before && { ...before, to });
  });
  const onPointerUp = primary((event) => {
    setDrag(null);
    const to = shareOf(event);
    const { width } = event.currentTarget.getBoundingClientRect();
    if (drag !== null && Math.abs(to - drag.from) * width >= TAP) onDrop({ ...drag, to });
  });
  const onPointerCancel = primary(() => setDrag(null));
  return { drag, handlers: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel } };
}

/** 離すまでは、なぞっている範囲だけを描く。動かすたびに拡大すると、全部の行を描き直すため */
function Strip({ tree, whole, shown, onZoom }: Props) {
  const { drag, handlers } = useDrag(({ from, to }) =>
    onZoom(fitTo(whole, periodOf(whole, from, to))),
  );
  return (
    <svg
      role="img"
      aria-label="全体図"
      className="block h-16 w-full cursor-crosshair touch-pan-y rounded-sm bg-muted/50 select-none"
      {...handlers}
    >
      <Bars tree={tree} whole={whole} />
      <Frame whole={whole} shown={drag === null ? shown : periodOf(whole, drag.from, drag.to)} />
    </svg>
  );
}

const Bars = memo(function Bars({ tree, whole }: Pick<Props, "tree" | "whole">) {
  const nodes = useMemo(() => spanNodesOf(tree), [tree]);
  const range = { ...whole, origin: whole.from };
  // 多ければ重ねて、図の高さを変えない
  const height = Math.min(Math.max(80 / nodes.length, 3), 12);
  const step = (100 - height) / Math.max(nodes.length - 1, 1);
  return nodes.map((node, i) => {
    const mark = markOf(node, range);
    if (mark === null) return null;
    // 長さの分からないものは、ここでは最小の幅で場所だけを出す
    const width = mark.width ?? 0.8;
    return (
      <rect
        key={node.id}
        x={percent(Math.min(mark.x, 100 - width))}
        y={percent(i * step)}
        width={percent(width)}
        height={percent(height)}
        className={node.result?.bad === true ? "fill-destructive" : FILLS[node.lane]}
      />
    );
  });
});

/** 表示している区間の外を薄くする */
function Frame({ whole, shown }: Pick<Props, "whole" | "shown">) {
  // 長さが無ければ、選べる区間も無い
  if (whole.to <= whole.from) return null;
  const share = 100 / Math.max(whole.to - whole.from, 1);
  const left = (shown.from - whole.from) * share;
  const right = (shown.to - whole.from) * share;
  if (left <= 0 && right >= 100) return null;
  return (
    <>
      <rect width={percent(left)} height="100%" className="fill-background/75" />
      <rect
        x={percent(right)}
        width={percent(Math.max(100 - right, 0))}
        height="100%"
        className="fill-background/75"
      />
      <rect
        data-shown=""
        x={percent(left)}
        width={percent(right - left)}
        height="100%"
        className="fill-none stroke-foreground"
      />
    </>
  );
}
