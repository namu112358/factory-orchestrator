import { useMemo, useState } from "react";

import type { Span } from "../lib/trace-api.ts";
import { fitTo, type Period } from "../lib/trace-axis.ts";
import { rangeOf } from "../lib/trace-summary.ts";
import { treeOf } from "../lib/trace-tree.ts";
import { TraceOverview } from "./trace-overview.tsx";
import { TraceTree } from "./trace-tree.tsx";

/** 表示する区間は 1 つだけ持ち、全体図・軸・棒で同じものを使う */
export function TraceChart({ spans }: Readonly<{ spans: readonly Span[] }>) {
  /** null は全体。時刻で持ち、読み直しで全体が延びても同じ区間を見せる */
  const [zoomed, setZoomed] = useState<Period | null>(null);
  const tree = useMemo(() => treeOf(spans), [spans]);
  const whole = useMemo(() => rangeOf(spans), [spans]);
  const range = useMemo(() => {
    if (whole === null) return null;
    const shown = zoomed === null ? null : fitTo(whole, zoomed);
    return { ...(shown ?? whole), origin: whole.from };
  }, [whole, zoomed]);
  return (
    <>
      {whole !== null && range !== null && (
        <TraceOverview tree={tree} whole={whole} shown={range} onZoom={setZoomed} />
      )}
      <TraceTree tree={tree} range={range} />
    </>
  );
}
