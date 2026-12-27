import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";

import { AccountOnly } from "@/components/account-only";
import { DeployComparison } from "@/components/deploy-comparison";
import { QueryErrorNote } from "@/components/error-note";
import { KpiTiles } from "@/components/kpi-tiles";
import { PullResults } from "@/components/pull-results";
import { TrendChart } from "@/components/trend-chart";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { WorkCosts } from "@/components/work-costs";

import { kpiOf } from "../../../src/console/core/kpi.ts";
import { byCodeUnit } from "../../../src/flow/core/order.ts";
import { type Dashboard, dashboardQuery } from "../lib/api.ts";

const DAY = 24 * 60 * 60 * 1000;

export const Route = createFileRoute("/dashboard")({
  component: () => <AccountOnly>{(account) => <Page account={account} />}</AccountOnly>,
});

function Page({ account }: Readonly<{ account: string }>) {
  const { data, error } = useQuery(dashboardQuery(account));
  if (data === undefined) {
    return error === null ? (
      <p className="text-muted-foreground">読み込んでいます…</p>
    ) : (
      <QueryErrorNote error={error} />
    );
  }
  return (
    <>
      <QueryErrorNote error={error} />
      {data.pulls.length === 0 && data.works.length === 0 ? (
        <p className="text-muted-foreground">
          マージした PR の記録がまだありません。過去 60 日の分から、1 時間ごとに少しずつ埋まります。
        </p>
      ) : (
        <Overview key={account} dashboard={data} />
      )}
      <Counting />
      <PullResults account={account} />
    </>
  );
}

const EVERY = "";

function Overview({ dashboard }: Readonly<{ dashboard: Dashboard }>) {
  const [days, setDays] = useState(7);
  const [repository, setRepository] = useState(EVERY);
  const [chosen, setChosen] = useState<number | null>(null);
  const { until, now } = dashboard;
  const repositories = [
    ...new Set([...dashboard.pulls, ...dashboard.works].map((row) => row.repository)),
  ].toSorted(byCodeUnit);
  const chosenOnly = <T extends { repository: string }>(rows: readonly T[]) =>
    rows.filter((row) => repository === EVERY || row.repository === repository);
  const pulls = chosenOnly(dashboard.pulls);
  const day = dashboard.days.find(({ start }) => start === chosen);
  const start = until - days * DAY;
  return (
    <>
      <div className="flex flex-wrap gap-2">
        <ToggleGroup
          aria-label="期間"
          variant="outline"
          spacing={0}
          value={[String(days)]}
          onValueChange={([value]) => value !== undefined && setDays(Number(value))}
        >
          <ToggleGroupItem value="7">7 日</ToggleGroupItem>
          <ToggleGroupItem value="30">30 日</ToggleGroupItem>
        </ToggleGroup>
        {repositories.length > 1 && (
          <RepositoryFilter
            repositories={repositories}
            chosen={repository}
            onChoose={setRepository}
          />
        )}
      </div>
      <KpiTiles
        now={kpiOf(pulls, start, until)}
        before={kpiOf(pulls, start - days * DAY, start)}
        days={days}
      />
      <TrendChart
        dashboard={{ until, days: dashboard.days, pulls }}
        days={days}
        chosen={day}
        onChoose={(at) => setChosen(at === chosen ? null : at)}
      />
      {day !== undefined && (
        <DeployComparison pulls={pulls} now={now} day={day} onClose={() => setChosen(null)} />
      )}
      <WorkCosts works={chosenOnly(dashboard.works)} from={start} to={until} />
    </>
  );
}

type FilterProps = {
  repositories: readonly string[];
  chosen: string;
  onChoose: (repository: string) => void;
};

function RepositoryFilter({ repositories, chosen, onChoose }: Readonly<FilterProps>) {
  return (
    <NativeSelect
      aria-label="リポジトリ"
      value={chosen}
      onChange={(event) => onChoose(event.target.value)}
    >
      <NativeSelectOption value={EVERY}>すべてのリポジトリ</NativeSelectOption>
      {repositories.map((name) => (
        <NativeSelectOption key={name} value={name}>
          {name}
        </NativeSelectOption>
      ))}
    </NativeSelect>
  );
}

function Counting() {
  return (
    <details className="text-sm">
      <summary className="cursor-pointer font-medium">数え方</summary>
      <ul className="grid list-disc gap-1 pt-2 pl-4 text-muted-foreground">
        <li>数えるのは、マージした PR です。版の PR は除きます。</li>
        <li>
          自動マージ: 人が承認もマージもせずに入った PR。人と AI が対話で作った PR も含みます。
        </li>
        <li>作るところから無人: 自動マージのうち、人と対話せずに、AI の回が作った PR。</li>
        <li>
          着手: AI の回が始まった時刻。人と作った PR は、最初の commit
          の時刻です（その前に調べていた時間は入りません）。
        </li>
        <li>突き返し: Pullfrog か SonarQube が不合格にした commit の数。両方でも 1 回です。</li>
        <li>後で直しが要った: 14 日の内に、戻されたか、ほかの PR や Issue で原因とされた PR。</li>
        <li>
          人と進めた作業の費用: 種類は、セッションの中で AI が付けます。付けなければ、作った PR
          の題から決めます。どちらも無い作業は入りません。
        </li>
      </ul>
    </details>
  );
}
