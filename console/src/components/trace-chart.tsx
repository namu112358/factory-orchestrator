import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";

import type { Span } from "../lib/trace-api.ts";
import { fitTo, type Period } from "../lib/trace-axis.ts";
import { rangeOf } from "../lib/trace-summary.ts";
import { type Filter, filterTree, hitOf, placeOf, spanNodesOf, treeOf } from "../lib/trace-tree.ts";
import { TraceDetail } from "./trace-detail.tsx";
import { TraceFilter } from "./trace-filter.tsx";
import { TraceOverview } from "./trace-overview.tsx";
import { TraceTree } from "./trace-tree.tsx";

/** 表示する区間は 1 つだけ持ち、全体図・軸・棒で同じものを使う */
function useShownRange(spans: readonly Span[]) {
  /** null は全体。時刻で持ち、読み直しで全体が延びても同じ区間を見せる */
  const [zoomed, setZoomed] = useState<Period | null>(null);
  const whole = useMemo(() => rangeOf(spans), [spans]);
  const range = useMemo(() => {
    if (whole === null) return null;
    const shown = zoomed === null ? null : fitTo(whole, zoomed);
    return { ...(shown ?? whole), origin: whole.from };
  }, [whole, zoomed]);
  return { whole, range, setZoomed };
}

function useFilteredTree(spans: readonly Span[]) {
  const [filter, setFilter] = useState<Filter>({ word: "", badOnly: false });
  // 行が 2,000 個あっても、文字を打つ手を止めない
  const applied = useDeferredValue(filter);
  const whole = useMemo(() => treeOf(spans), [spans]);
  const { tree, hits } = useMemo(() => {
    const hit = hitOf(applied);
    if (hit === null) return { tree: whole, hits: null };
    return { tree: filterTree(whole, hit), hits: spanNodesOf(whole).filter(hit).length };
  }, [whole, applied]);
  const scope = hits === null ? "" : JSON.stringify(applied);
  return { filter, setFilter, whole, tree, hits, scope };
}

type Props = Readonly<{ spans: readonly Span[]; dropped: number }>;

export function TraceChart({ spans, dropped }: Props) {
  const { whole, range, setZoomed } = useShownRange(spans);
  const [selected, setSelected] = useState<string | null>(null);
  const chart = useRef<HTMLDivElement>(null);
  const { filter, setFilter, whole: wholeTree, tree, hits, scope } = useFilteredTree(spans);
  const place = useMemo(() => placeOf(tree, selected), [tree, selected]);
  // 押した行を、下に留めた詳細の裏に隠さない
  useEffect(() => {
    chart.current?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest" });
  }, [selected]);
  const close = () => {
    setSelected(null);
    // 押したボタンが消えても、キーボードの位置を失わない
    chart.current?.querySelector<HTMLElement>("tbody > tr[tabindex='0']")?.focus();
  };
  return (
    <>
      {whole !== null && range !== null && (
        <TraceOverview tree={wholeTree} whole={whole} shown={range} onZoom={setZoomed} />
      )}
      <TraceFilter filter={filter} onChange={setFilter} hits={hits} dropped={dropped} />
      <div
        ref={chart}
        data-detail={place === null ? undefined : ""}
        className="@3xl/main:flex @3xl/main:items-stretch"
      >
        <div className="min-w-0 flex-1">
          <TraceTree
            tree={tree}
            scope={scope}
            range={range}
            selected={selected}
            onSelect={setSelected}
          />
        </div>
        {/* 読み上げに伝わるように、中身が無い間も置いておく */}
        <div
          aria-live="polite"
          className="sticky bottom-0 @3xl/main:top-0 @3xl/main:bottom-auto @3xl/main:self-start"
        >
          {place !== null && <TraceDetail place={place} onZoom={setZoomed} onClose={close} />}
        </div>
      </div>
    </>
  );
}
