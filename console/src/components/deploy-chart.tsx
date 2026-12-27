import { cn } from "cn";
import type { ReactNode } from "react";

import { Card, CardContent } from "@/components/ui/card";

import type { DeployDay, Deploys } from "../lib/api.ts";
import { formatClock, formatCost, formatDay, formatMinutes } from "../lib/words.ts";

const DAY = 24 * 60 * 60 * 1000;
const HEIGHT = 72;
/** 1 日の幅（約 3.3%）より細くして、狭い画面でも隣とくっつけない */
const BAR = 2;

type Props = {
  deploys: Deploys;
  shown: DeployDay | undefined;
  onChoose: (from: number) => void;
};

type Frame = {
  /** 時刻を、横の位置（%）にする */
  x: (at: number) => number;
  days: readonly DeployDay[];
  shown: DeployDay | undefined;
  /** 比べている前後の期間 */
  spans: readonly { from: number; to: number }[];
};

/** 同じ時間の軸に 4 つのものさしを積み、配布の線を縦に通す */
export function DeployChart({ deploys, shown, onChoose }: Readonly<Props>) {
  const { from, until, window_days, days, runs, pulls } = deploys;
  const x = (at: number): number =>
    (Math.min(Math.max(at, from), until) - from) / ((until - from) / 100);
  const width = window_days * DAY;
  const spans =
    shown === undefined
      ? []
      : [
          { from: shown.from - width, to: shown.from },
          { from: shown.to, to: Math.min(shown.to + width, deploys.now) },
        ];
  const frame: Frame = { x, days, shown, spans };
  return (
    <Card>
      <CardContent className="grid gap-4">
        <Strip frame={frame} onChoose={onChoose} />
        <Bars
          frame={frame}
          from={from}
          title="自動の回"
          unit="回"
          bad="止まった"
          good="済んだ"
          points={runs.map(({ at, stopped }) => ({ at, bad: stopped }))}
        />
        <Dots
          frame={frame}
          title="1 回の所要時間（実装の回）"
          format={formatMinutes}
          points={runs.map(({ at, minutes }) => ({ at, value: minutes }))}
        />
        <Dots
          frame={frame}
          title="1 回の費用（実装の回）"
          format={formatCost}
          points={runs.map(({ at, cost }) => ({ at, value: cost }))}
        />
        <Bars
          frame={frame}
          from={from}
          title="マージした自動の PR"
          unit="件"
          bad="戻された・直しを生んだ"
          good="ほか"
          points={pulls.map(({ at, troubled }) => ({ at, bad: troubled }))}
        />
        <Axis from={from} until={until} x={x} />
      </CardContent>
    </Card>
  );
}

/** 押せる配布の印 */
function Strip({ frame, onChoose }: Readonly<{ frame: Frame; onChoose: Props["onChoose"] }>) {
  return (
    <div className="grid gap-1">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4">
        <h3 className="text-sm font-medium">配布した日</h3>
        <p className="flex gap-3 text-xs text-muted-foreground">
          <span className="flex items-center gap-1">
            <Mark filled />
            手順書も変わった
          </span>
          <span className="flex items-center gap-1">
            <Mark filled={false} />
            ほか
          </span>
        </p>
      </div>
      <div className="relative ml-14 h-6">
        {frame.days.map((day) => (
          <button
            key={day.from}
            type="button"
            aria-pressed={day === frame.shown}
            aria-label={`${formatDay(day.from)} の配布`}
            title={`${formatDay(day.from)} ${day.deploys.map(({ at }) => formatClock(at)).join("・")}${day.guides_changed ? "　手順書も変わった" : ""}`}
            style={{ left: `${frame.x(day.to)}%` }}
            onClick={() => onChoose(day.from)}
            className="group absolute top-0 grid size-6 -translate-x-1/2 place-items-center rounded-full outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            {/* 毎日配っても隣と重ならない大きさにする。回数は下の一覧に出す */}
            <Mark
              filled={day.guides_changed}
              className={
                day === frame.shown
                  ? "size-4 border-foreground ring-2 ring-foreground/20"
                  : "group-hover:size-4"
              }
            />
          </button>
        ))}
      </div>
    </div>
  );
}

function Mark({ filled, className }: Readonly<{ filled: boolean; className?: string }>) {
  return (
    <span
      className={cn(
        "size-2.5 rounded-full border-2 border-muted-foreground",
        filled ? "bg-foreground" : "bg-card",
        className,
      )}
    />
  );
}

type PanelProps = {
  frame: Frame;
  title: string;
  legend?: ReactNode;
  top: string;
  label: string;
  empty: boolean;
  children: ReactNode;
};

function Panel({ frame, title, legend, top, label, empty, children }: Readonly<PanelProps>) {
  return (
    <section className="grid gap-1" aria-label={title}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4">
        <h3 className="text-sm font-medium">{title}</h3>
        {legend}
      </div>
      <div className="grid grid-cols-[3rem_minmax(0,1fr)] gap-2">
        <div className="flex flex-col justify-between text-right text-xs text-muted-foreground tabular-nums">
          <span>{empty ? "" : top}</span>
          <span>0</span>
        </div>
        <svg
          role="img"
          aria-label={label}
          width="100%"
          height={HEIGHT}
          className="overflow-visible"
        >
          {frame.spans.map((span) => (
            <rect
              key={span.from}
              x={`${frame.x(span.from)}%`}
              width={`${Math.max(0, frame.x(span.to) - frame.x(span.from))}%`}
              height={HEIGHT}
              className="fill-muted"
            />
          ))}
          <line x1="0" x2="100%" y1={HEIGHT} y2={HEIGHT} className="stroke-border" />
          {children}
          {frame.days.map((day) => (
            <line
              key={day.from}
              x1={`${frame.x(day.to)}%`}
              x2={`${frame.x(day.to)}%`}
              y1={-4}
              y2={HEIGHT}
              strokeWidth={day === frame.shown ? 1.5 : 1}
              className={day === frame.shown ? "stroke-foreground" : "stroke-muted-foreground/50"}
            />
          ))}
          {empty && (
            <text
              x="50%"
              y={HEIGHT / 2}
              textAnchor="middle"
              className="fill-muted-foreground text-xs"
            >
              この 30 日の記録はありません
            </text>
          )}
        </svg>
      </div>
    </section>
  );
}

type BarsProps = {
  frame: Frame;
  from: number;
  title: string;
  unit: string;
  bad: string;
  good: string;
  points: readonly { at: number; bad: boolean }[];
};

function Bars({ frame, from, title, unit, bad, good, points }: Readonly<BarsProps>) {
  const days = [...Map.groupBy(points, ({ at }) => Math.floor((at - from) / DAY))].map(
    ([day, all]) => ({
      at: from + day * DAY,
      total: all.length,
      bad: all.filter((point) => point.bad).length,
    }),
  );
  const most = Math.max(1, ...days.map(({ total }) => total));
  const badAll = points.filter((point) => point.bad).length;
  return (
    <Panel
      frame={frame}
      title={title}
      top={`${most} ${unit}`}
      label={`${title}: ${points.length} ${unit}のうち、${bad}もの ${badAll} ${unit}`}
      empty={points.length === 0}
      legend={
        <p className="flex gap-3 text-xs text-muted-foreground">
          <Key className="bg-chart">{bad}</Key>
          <Key className="bg-muted-foreground/40">{good}</Key>
        </p>
      }
    >
      {days.map(({ at, total, bad: hit }) => {
        const left = `${frame.x(at + DAY / 2) - BAR / 2}%`;
        const tall = (total / most) * HEIGHT;
        const low = (hit / most) * HEIGHT;
        return (
          <g key={at}>
            <title>{`${formatDay(at)}　${bad} ${hit} ${unit}・${good} ${total - hit} ${unit}`}</title>
            <rect
              x={left}
              y={HEIGHT - tall}
              width={`${BAR}%`}
              height={Math.max(0, tall - low - (hit > 0 && total > hit ? 2 : 0))}
              rx={2}
              className="fill-muted-foreground/40"
            />
            <rect
              x={left}
              y={HEIGHT - low}
              width={`${BAR}%`}
              height={low}
              rx={2}
              className="fill-chart"
            />
          </g>
        );
      })}
    </Panel>
  );
}

function Key({ className, children }: Readonly<{ className: string; children: ReactNode }>) {
  return (
    <span className="flex items-center gap-1">
      <span className={cn("size-2 rounded-xs", className)} />
      {children}
    </span>
  );
}

type DotsProps = {
  frame: Frame;
  title: string;
  format: (value: number) => string;
  points: readonly { at: number; value: number | null }[];
};

/** 件数が少ないので、日ごとの平均に丸めず、1 回を 1 つの点で出す */
function Dots({ frame, title, format, points }: Readonly<DotsProps>) {
  const known = points.flatMap(({ at, value }) => (value === null ? [] : [{ at, value }]));
  const most = Math.max(...known.map(({ value }) => value), Number.MIN_VALUE);
  return (
    <Panel
      frame={frame}
      title={title}
      top={format(most)}
      label={`${title}: ${known.length} 回`}
      empty={known.length === 0}
    >
      {known.map(({ at, value }) => (
        <circle
          key={`${at}-${value}`}
          cx={`${frame.x(at)}%`}
          cy={HEIGHT - (value / most) * (HEIGHT - 4)}
          r={4}
          strokeWidth={2}
          className="fill-chart stroke-card"
        >
          <title>{`${formatDay(at)} ${formatClock(at)}　${format(value)}`}</title>
        </circle>
      ))}
    </Panel>
  );
}

function Axis({ from, until, x }: Readonly<Pick<Deploys, "from" | "until"> & Pick<Frame, "x">>) {
  const ticks = Array.from({ length: Math.round((until - from) / DAY) }, (_, i) => from + i * DAY);
  return (
    <div className="relative ml-14 h-4 text-xs text-muted-foreground tabular-nums">
      {ticks
        // 右端の日付は、狭い画面で枠からはみ出る
        .filter((_, i) => i % 7 === 0 && i < ticks.length - 3)
        .map((at) => (
          <span key={at} className="absolute" style={{ left: `${x(at)}%` }}>
            {formatDay(at)}
          </span>
        ))}
    </div>
  );
}
