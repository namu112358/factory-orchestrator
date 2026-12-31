import { XIcon } from "lucide-react";

import type { Period } from "../lib/trace-axis.ts";
import { itemsOf, titleOf } from "../lib/trace-detail.ts";
import type { Place } from "../lib/trace-tree.ts";
import { Button } from "./ui/button.tsx";

type Props = Readonly<{ place: Place; onZoom: (period: Period) => void; onClose: () => void }>;

export function TraceDetail({ place, onZoom, onClose }: Props) {
  const { start, end } = place.node;
  const period = start === null || end === null ? null : { from: start, to: end };
  return (
    <section
      aria-label="行の詳細"
      className="grid max-h-[45svh] gap-3 overflow-y-auto border-t bg-card px-4 py-3 text-xs @3xl/main:max-h-[80svh] @3xl/main:w-64 @3xl/main:border-l"
    >
      <div className="flex items-start justify-between gap-2">
        <h2 className="min-w-0 text-sm font-semibold wrap-anywhere">{titleOf(place.node)}</h2>
        <Button variant="ghost" size="icon-sm" aria-label="詳細を閉じる" onClick={onClose}>
          <XIcon aria-hidden="true" />
        </Button>
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 @3xl/main:grid-cols-1">
        {itemsOf(place).map(([title, value]) => (
          <div key={`${title}:${value}`}>
            <dt className="text-muted-foreground">{title}</dt>
            <dd className="wrap-anywhere tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <Button
        variant="outline"
        size="sm"
        className="justify-self-start"
        disabled={period === null}
        onClick={() => period !== null && onZoom(period)}
      >
        この区間に拡大
      </Button>
    </section>
  );
}
