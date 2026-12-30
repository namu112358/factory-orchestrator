import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";

import { QueryErrorNote } from "@/components/error-note";
import { HomeCard } from "@/components/home-card";
import { TrendLine } from "@/components/trend-line";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

import {
  type Activity,
  activityQuery,
  type Counted,
  type Hours,
  type Rates,
} from "../lib/activity-api.ts";
import { formatShortTime } from "../lib/words.ts";

const PERIODS = [
  { hours: 6, words: "6 時間" },
  { hours: 24, words: "24 時間" },
  { hours: 168, words: "7 日" },
] as const satisfies readonly { hours: Hours; words: string }[];
type Period = (typeof PERIODS)[number];

const signed = (difference: number): string => {
  if (difference === 0) return "±0";
  return difference > 0 ? `+${difference}` : `−${-difference}`;
};

const percent = (rate: number): number => Math.round(rate * 100);

type Props = Readonly<{ account: string; repository: string }>;

/** 期間は、この枠の数字だけに効く（画面の上に置くと、全部に効くように見える） */
export function ActivityCard({ account, repository }: Props) {
  const [period, setPeriod] = useState<Period>(PERIODS[1]);
  const { data, error, dataUpdatedAt } = useQuery(activityQuery(account, repository, period.hours));
  return (
    <HomeCard
      title="自動化の成績"
      note="選んだ期間の合計"
      action={<PeriodChoice period={period} onChoose={setPeriod} />}
    >
      <QueryErrorNote error={error} />
      {data === undefined ? (
        <p className="p-(--card-spacing) text-muted-foreground">
          {error === null ? "読み込んでいます…" : "成績を読めませんでした。"}
        </p>
      ) : (
        <>
          <Figures activity={data} words={period.words} />
          <p className="border-t px-(--card-spacing) py-3 text-xs text-muted-foreground">
            {formatShortTime(dataUpdatedAt)} に読み込んだ記録です。マージは毎時足すので、最後の 1
            時間ほどの分はまだ入りません。
          </p>
        </>
      )}
    </HomeCard>
  );
}

type ChoiceProps = Readonly<{ period: Period; onChoose: (period: Period) => void }>;

function PeriodChoice({ period, onChoose }: ChoiceProps) {
  return (
    <ToggleGroup
      aria-label="成績の期間"
      className="rounded-lg bg-muted p-1"
      spacing={0}
      value={[String(period.hours)]}
      onValueChange={([chosen]) => {
        const next = PERIODS.find(({ hours }) => String(hours) === chosen);
        if (next !== undefined) onChoose(next);
      }}
    >
      {PERIODS.map(({ hours, words }) => (
        <ToggleGroupItem
          key={hours}
          value={String(hours)}
          className="h-10 rounded-md! px-3! text-muted-foreground aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-sm sm:h-8"
        >
          {words}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

function Figures({ activity, words }: Readonly<{ activity: Activity; words: string }>) {
  return (
    <dl className="grid grid-cols-2 gap-x-4 gap-y-5 p-(--card-spacing) @3xl/main:grid-cols-4">
      <Count title="自動の起動" counted={activity.fires} words={words} />
      <Count title="自動マージ" counted={activity.auto_merges} words={words} />
      <Rate
        title="自動マージ率"
        rates={activity.auto_merge_rate}
        words={words}
        note="人の操作なしでマージ"
      />
      <Rate
        title="自動実装率"
        rates={activity.unattended_rate}
        words={words}
        note="AI だけで実装"
      />
    </dl>
  );
}

type FigureProps = Readonly<{ title: string; value: ReactNode; children: ReactNode }>;

function Figure({ title, value, children }: FigureProps) {
  return (
    <div className="min-w-0">
      <dt className="text-muted-foreground">{title}</dt>
      <dd>
        <div className="flex flex-wrap items-end gap-x-3 text-2xl font-semibold tabular-nums">
          {value}
        </div>
        <div className="grid gap-0.5 pt-1 text-xs text-muted-foreground tabular-nums">
          {children}
        </div>
      </dd>
    </div>
  );
}

type CountProps = Readonly<{ title: string; counted: Counted; words: string }>;

function Count({ title, counted: { current, previous, trend }, words }: CountProps) {
  return (
    <Figure
      title={title}
      value={
        <>
          {current}
          <TrendLine values={trend} label={`${title}の、直近 ${words}の推移`} />
        </>
      }
    >
      <p>
        前の {words}は {previous}（{signed(current - previous)}）
      </p>
    </Figure>
  );
}

type RateProps = Readonly<{ title: string; rates: Rates; words: string; note: string }>;

/** マージが無い期間は、全部が人の手を通った期間（0%）と見分ける */
function Rate({ title, rates: { current, previous }, words, note }: RateProps) {
  const now = current.rate === null ? null : percent(current.rate);
  const before = previous.rate === null ? null : percent(previous.rate);
  const difference = now === null || before === null ? "" : `（${signed(now - before)} pt）`;
  return (
    <Figure title={title} value={now === null ? "—" : `${now}%`}>
      <p>{now === null ? "マージなし" : `${current.total} 件中 ${current.count} 件（${note}）`}</p>
      <p>
        前の {words}は {before === null ? "マージなし" : `${before}%${difference}`}
      </p>
    </Figure>
  );
}
