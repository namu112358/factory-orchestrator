import { cn } from "cn";
import { memo } from "react";

import { type Mark, markOf, type Range, ticksOf } from "../lib/trace-axis.ts";
import type { Lane, Node } from "../lib/trace-tree.ts";

/** 位置は SVG の属性で決める。CSP の style-src 'self' が style 属性を止めるため */
export const percent = (value: number): string => `${value}%`;

export const FILLS: Record<Lane, string> = {
  plain: "fill-muted-foreground",
  main: "fill-trace-main",
  sub1: "fill-trace-sub1",
  sub2: "fill-trace-sub2",
  sub3: "fill-trace-sub3",
  local: "fill-trace-local",
  check: "fill-trace-check",
  queue: "fill-trace-queue",
};

export function TraceBar({ node, range }: Readonly<{ node: Node; range: Range }>) {
  const mark = markOf(node, range);
  if (mark === null) return null;
  // 線を先に描いて、枠を塗りの外側だけに出す。短い棒で、種類の色が枠に隠れないように
  const frame = node.result?.bad === true ? "stroke-destructive stroke-4 [paint-order:stroke]" : "";
  return (
    <svg
      role="img"
      aria-label={mark.words}
      className={cn("block h-3.5 w-full overflow-visible", FILLS[node.lane])}
    >
      <Shape mark={mark} className={frame} />
    </svg>
  );
}

function Shape({ mark, className }: Readonly<{ mark: Mark; className: string }>) {
  const x = percent(mark.x);
  if (mark.width === null) return <circle cx={x} cy="7" r="4" className={className} />;
  return <rect x={x} y="1" width={percent(mark.width)} height="12" rx="2" className={className} />;
}

/** 端の目盛りの文字を、軸の外に出さない */
function anchorOf(x: number): "start" | "middle" | "end" {
  if (x < 8) return "start";
  return x > 92 ? "end" : "middle";
}

export function AxisWords({ range }: Readonly<{ range: Range }>) {
  return (
    <svg aria-hidden="true" className="block h-4 w-full fill-current tabular-nums">
      {ticksOf(range).map(({ x, words }) => (
        <text key={x} x={percent(x)} y="12" textAnchor={anchorOf(x)}>
          {words}
        </text>
      ))}
    </svg>
  );
}

/** 行ごとに引くと、スパンの多い PR で線が何千本にもなるので、全部の行の後ろに 1 度だけ引く */
export const AxisLines = memo(function AxisLines({ range }: Readonly<{ range: Range }>) {
  return (
    <svg aria-hidden="true" className="block size-full stroke-border">
      {ticksOf(range).map(({ x }) => (
        <line key={x} x1={percent(x)} x2={percent(x)} y1="0" y2="100%" />
      ))}
    </svg>
  );
});
