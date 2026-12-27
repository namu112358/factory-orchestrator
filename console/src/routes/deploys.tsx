import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";

import { AccountOnly } from "@/components/account-only";
import { DeployChart } from "@/components/deploy-chart";
import { DeployComparison } from "@/components/deploy-comparison";
import { DeployList } from "@/components/deploy-list";
import { QueryErrorNote } from "@/components/error-note";

import { type Deploys, deploysQuery } from "../lib/api.ts";

export const Route = createFileRoute("/deploys")({
  component: () => <AccountOnly>{(account) => <Page account={account} />}</AccountOnly>,
});

function Page({ account }: Readonly<{ account: string }>) {
  const { data, error } = useQuery(deploysQuery(account));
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
      <Overview key={account} deploys={data} />
    </>
  );
}

function Overview({ deploys }: Readonly<{ deploys: Deploys }>) {
  const [chosen, setChosen] = useState<number | null>(null);
  const day = deploys.days.find(({ from }) => from === chosen) ?? deploys.days[0];
  return (
    <>
      <p className="text-muted-foreground">
        配布の前と後で、AI の働きが変わったかを見ます。縦の線が配布、灰色の帯が比べている期間です。
      </p>
      <DeployChart deploys={deploys} shown={day} onChoose={setChosen} />
      {day === undefined ? (
        <p className="text-muted-foreground">
          配布の記録はまだありません。次の配布から、1 時間以内に残ります。
        </p>
      ) : (
        <div className="grid items-start gap-4 @3xl/main:grid-cols-[19rem_minmax(0,1fr)]">
          <DeployList days={deploys.days} shown={day.from} onChoose={setChosen} />
          <DeployComparison day={day} windowDays={deploys.window_days} now={deploys.now} />
        </div>
      )}
      <ul className="grid list-disc gap-1 pl-4 text-xs text-muted-foreground">
        <li>
          Worker のエラーと応答の速さは、Cloudflare の各 Worker の Metrics
          で見られます。そこにも配布の線が出ます。
        </li>
        <li>所要時間と費用は、実装の回だけです。費用は Claude Code の見積もりです。</li>
        <li>1 時間の内に 2 回配ると、後の 1 回だけが残ります。</li>
      </ul>
    </>
  );
}
