import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import * as v from "valibot";

import { AccountOnly } from "@/components/account-only";
import { QueryErrorNote } from "@/components/error-note";
import { PullLink } from "@/components/issue-link";
import { RepositoryOnly } from "@/components/repository-only";
import { TraceChart } from "@/components/trace-chart";
import { Card, CardContent } from "@/components/ui/card";

import { type Trace, traceQuery } from "../lib/trace-api.ts";
import { formatDuration, formatUsd, summaryOf } from "../lib/trace-summary.ts";
import { formatTime } from "../lib/words.ts";

const pullNumber = v.optional(v.pipe(v.number(), v.integer(), v.minValue(1)));
const searchSchema = v.object({ pr: v.optional(v.fallback(pullNumber, undefined)) });

export const Route = createFileRoute("/trace")({
  validateSearch: searchSchema,
  component: () => <AccountOnly>{(account) => <Screen account={account} />}</AccountOnly>,
});

function Screen({ account }: Readonly<{ account: string }>) {
  const { pr, repository: asked } = Route.useSearch();
  if (pr === undefined) {
    return (
      <p className="text-muted-foreground">
        見る PR の番号を、URL に付けて開きます（例: /trace?repository=名前&pr=番号）。
      </p>
    );
  }
  // 見られないリポジトリの名指しは API が断る。選べる先頭のリポジトリに替えると、同じ番号の別の PR を見せる
  return (
    <RepositoryOnly>
      {(shown) => {
        const repository = asked ?? shown;
        // 別の PR に移ったら、開け閉めと拡大を引き継がない
        const key = `${repository}#${pr}`;
        return <PullTrace key={key} account={account} repository={repository} pr={pr} />;
      }}
    </RepositoryOnly>
  );
}

type Props = Readonly<{ account: string; repository: string; pr: number }>;

function PullTrace({ account, repository, pr }: Props) {
  const { data, error } = useQuery(traceQuery(account, repository, pr));
  if (data === undefined) {
    if (error !== null) return <QueryErrorNote error={error} />;
    return <p className="text-muted-foreground">読み込んでいます…</p>;
  }
  return (
    <>
      <QueryErrorNote error={error} />
      {/* 既定の overflow-hidden では、行の詳細を画面の端に留められない */}
      <Card className="overflow-clip">
        <Summary trace={data} />
        {data.spans.length > 0 && <TraceChart spans={data.spans} dropped={data.dropped_spans} />}
      </Card>
    </>
  );
}

function Summary({ trace }: Readonly<{ trace: Trace }>) {
  const { range, subagents, failed, estimated } = summaryOf(trace);
  const { cost_usd: cost, repository, title: pullTitle } = trace;
  const under = [
    pullTitle === null ? "題の記録がありません" : repository,
    range !== null && `${formatTime(range.from)} から`,
  ].filter(Boolean);
  const figures = [
    ["所要の時間", range === null ? "記録なし" : formatDuration(range.to - range.from)],
    ["スパン", trace.spans.length],
    ["別のエージェント", subagents ?? "記録なし"],
    ["失敗と突き返し", failed],
    [estimated ? "費用（推定を含む）" : "費用", cost === null ? "記録なし" : formatUsd(cost)],
  ] as const;
  return (
    <CardContent className="grid gap-4">
      <div>
        <PullLink repository={repository} pr={trace.pr} title={pullTitle ?? repository} />
        {under.length > 0 && <p className="text-xs text-muted-foreground">{under.join(" ・ ")}</p>}
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 @2xl/main:grid-cols-5">
        {figures.map(([title, value]) => (
          <div key={title}>
            <dt className="text-xs text-muted-foreground">{title}</dt>
            <dd className="text-lg font-semibold tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      {trace.dropped_spans > 0 && (
        <p className="text-warning-text">
          記録が多いので、AI の呼び出しと道具を {trace.dropped_spans}{" "}
          件省いています。スパンと、失敗と突き返しの数と、まとめた行の件数と時間には、省いた分が入っていません。
        </p>
      )}
    </CardContent>
  );
}
