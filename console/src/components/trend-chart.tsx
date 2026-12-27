import { cn } from "cn";

import { Card, CardContent } from "@/components/ui/card";

import { type Kpi, kpiOf } from "../../../src/console/core/kpi.ts";
import type { Dashboard, DeployDay } from "../lib/api.ts";
import { formatClock, formatDay, formatMinutes, formatTimes } from "../lib/words.ts";

const DAY = 24 * 60 * 60 * 1000;
const HEIGHT = 72;

type Props = {
  dashboard: Pick<Dashboard, "until" | "days" | "pulls">;
  days: number;
  chosen: DeployDay | undefined;
  onChoose: (start: number) => void;
};

type Measure = {
  title: string;
  /** 棒の高さ */
  of: (kpi: Kpi) => number;
  /** 下から積む内訳（足すと of になる）。無ければ、1 色で塗る */
  parts?: readonly { name: string; of: (kpi: Kpi) => number; fill: string; key: string }[];
  format: (value: number) => string;
};

const count = (value: number): string => `${value} 件`;

const MEASURES: readonly Measure[] = [
  {
    title: "マージした PR",
    of: (kpi) => kpi.merged,
    parts: [
      { name: "作るところから無人", of: (kpi) => kpi.alone, fill: "fill-chart", key: "bg-chart" },
      {
        name: "対話で作り、自動でマージ",
        of: (kpi) => kpi.auto - kpi.alone,
        fill: "fill-chart/45",
        key: "bg-chart/45",
      },
      {
        name: "人が承認・マージ",
        of: (kpi) => kpi.merged - kpi.auto,
        fill: "fill-muted-foreground/40",
        key: "bg-muted-foreground/40",
      },
    ],
    format: count,
  },
  {
    title: "着手からマージまで（平均）",
    of: (kpi) => kpi.lead_mean ?? 0,
    format: formatMinutes,
  },
  { title: "PR の突き返し（平均）", of: (kpi) => kpi.returned_mean ?? 0, format: formatTimes },
  { title: "後で直しが要った PR", of: (kpi) => kpi.troubled, format: count },
];

/** 今の期間と前の同じ長さの期間を、1 日 1 本の棒で続けて出す。配布があれば、上に印を置く */
export function TrendChart({ dashboard, days, chosen, onChoose }: Readonly<Props>) {
  const { until, pulls } = dashboard;
  const from = until - 2 * days * DAY;
  const points = Array.from({ length: 2 * days }, (_, i) => {
    const at = from + i * DAY;
    return { at, kpi: kpiOf(pulls, at, at + DAY) };
  });
  const deploys = dashboard.days.filter((day) => day.start >= from);
  const width = 100 / points.length;
  const x = (at: number): number => ((at - from) / DAY) * width;
  return (
    <Card>
      <CardContent className="grid gap-5">
        <div className="relative ml-16 h-4 text-xs text-muted-foreground">
          <span className="absolute left-0">前の {days} 日</span>
          <span className="absolute left-1/2 text-foreground">この {days} 日</span>
        </div>
        {MEASURES.map((measure) => (
          <Bars
            key={measure.title}
            measure={measure}
            points={points}
            chosen={chosen === undefined ? null : x(chosen.start) + width / 2}
          />
        ))}
        <div className="relative ml-16 h-4 text-xs text-muted-foreground tabular-nums">
          {points
            .filter((_, i) => i % Math.ceil(days / 2) === 0 && i < points.length - days / 5)
            .map(({ at }) => (
              <span key={at} className="absolute" style={{ left: `${x(at)}%` }}>
                {formatDay(at)}
              </span>
            ))}
        </div>
        {deploys.length > 0 && (
          <Deploys deploys={deploys} x={x} width={width} chosen={chosen} onChoose={onChoose} />
        )}
      </CardContent>
    </Card>
  );
}

type DeploysProps = Pick<Props, "chosen" | "onChoose"> & {
  deploys: readonly DeployDay[];
  /** 時刻の横の位置と、1 日の幅（%） */
  x: (at: number) => number;
  width: number;
};

function Deploys({ deploys, x, width, chosen, onChoose }: Readonly<DeploysProps>) {
  return (
    <div className="grid grid-cols-[3.5rem_minmax(0,1fr)] items-center gap-2">
      <h3 className="text-right text-xs text-muted-foreground">配布</h3>
      <div className="relative h-6">
        {deploys.map((day) => (
          <button
            key={day.start}
            type="button"
            aria-pressed={day === chosen}
            aria-label={`${formatDay(day.start)} の配布`}
            title={`${formatDay(day.start)} ${day.deploys.map(({ at }) => formatClock(at)).join("・")}`}
            style={{ left: `${x(day.start)}%`, width: `${width}%` }}
            onClick={() => onChoose(day.start)}
            className="group absolute top-0 grid h-6 place-items-center rounded-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            <span
              className={cn(
                "size-2 rotate-45 bg-muted-foreground group-hover:bg-foreground",
                day === chosen && "size-3 bg-foreground",
              )}
            />
          </button>
        ))}
      </div>
    </div>
  );
}

type BarsProps = {
  measure: Measure;
  points: readonly { at: number; kpi: Kpi }[];
  /** 選んだ配布の横の位置（%） */
  chosen: number | null;
};

function Bars({ measure, points, chosen }: Readonly<BarsProps>) {
  const { title, of, format } = measure;
  const parts = measure.parts ?? [{ name: title, of, fill: "fill-chart", key: "" }];
  const most = Math.max(...points.map(({ kpi }) => of(kpi)));
  const tall = (value: number): number => (most === 0 ? 0 : (value / most) * HEIGHT);
  const width = 100 / points.length;
  return (
    <section className="grid gap-1" aria-label={title}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4">
        <h3 className="text-sm font-medium">{title}</h3>
        {parts.length > 1 && <Legend parts={parts} />}
      </div>
      <div className="grid grid-cols-[3.5rem_minmax(0,1fr)] gap-2">
        <div className="flex flex-col justify-between text-right text-xs whitespace-nowrap text-muted-foreground tabular-nums">
          <span>{most === 0 ? "" : format(most)}</span>
          <span>0</span>
        </div>
        <svg
          role="img"
          aria-label={title}
          width="100%"
          height={HEIGHT}
          className="overflow-visible"
        >
          {/* 今の期間 */}
          <rect x="50%" width="50%" height={HEIGHT} className="fill-muted/60" />
          {points.map(({ at, kpi }, i) => (
            <Bar
              key={at}
              title={`${formatDay(at)}　${format(of(kpi))}`}
              left={i * width}
              width={width}
              parts={parts.map(({ name, fill, of: each }) => ({
                name,
                fill,
                height: tall(each(kpi)),
                text: format(each(kpi)),
              }))}
            />
          ))}
          <line x1="0" x2="100%" y1={HEIGHT} y2={HEIGHT} className="stroke-border" />
          {chosen !== null && (
            <line
              x1={`${chosen}%`}
              x2={`${chosen}%`}
              y1={0}
              y2={HEIGHT}
              strokeDasharray="3 3"
              className="stroke-foreground"
            />
          )}
        </svg>
      </div>
    </section>
  );
}

function Legend({ parts }: Readonly<{ parts: readonly { name: string; key: string }[] }>) {
  return (
    <p className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
      {parts.map(({ name, key }) => (
        <span key={name} className="flex items-center gap-1">
          <span className={cn("size-2 rounded-xs", key)} />
          {name}
        </span>
      ))}
    </p>
  );
}

type BarProps = {
  title: string;
  left: number;
  width: number;
  parts: readonly { name: string; fill: string; height: number; text: string }[];
};

function Bar({ title, left, width, parts }: Readonly<BarProps>) {
  const inside = parts.length > 1 ? parts.map(({ name, text }) => `　${name} ${text}`) : [];
  return (
    <g>
      <title>{`${title}${inside.join("")}`}</title>
      <rect x={`${left}%`} width={`${width}%`} height={HEIGHT} fill="transparent" />
      {parts.map(({ name, fill, height }, n) => {
        const below = parts.slice(0, n).reduce((sum, part) => sum + part.height, 0);
        return (
          <rect
            key={name}
            x={`${left + width * 0.15}%`}
            width={`${width * 0.7}%`}
            y={HEIGHT - below - height}
            // 積んだ境目に、すき間を空ける
            height={below > 0 ? Math.max(0, height - 1) : height}
            rx={1}
            className={fill}
          />
        );
      })}
    </g>
  );
}
