import type { ReactNode } from "react";

import { RepositoryHeading } from "@/components/repository-heading";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";

import type { PullResult, RepositoryResults, ResultSummary } from "../lib/api.ts";
import { formatCost, formatCount, formatTime, JOB_WORDS } from "../lib/words.ts";

const MEASURES: readonly { label: string; of: (summary: ResultSummary) => ReactNode }[] = [
  { label: "マージした PR", of: (s) => <Merged summary={s} /> },
  { label: "1 件あたりの費用", of: (s) => <AverageCost summary={s} /> },
  { label: "直しの回", of: (s) => (s.fix_runs === null ? "—" : `${s.fix_runs} 回`) },
  { label: "戻された", of: (s) => `${s.reverted} 件` },
  { label: "直しを生んだ", of: (s) => `${s.caused_fix} 件` },
];

export function ResultsCard({ results }: Readonly<{ results: RepositoryResults }>) {
  const { repository, summary, pulls } = results;
  const troubled = pulls.filter((pull) => pull.reverted || pull.caused_fix);
  return (
    <Card className="gap-0 pb-0">
      <CardContent className="grid gap-4 pb-4">
        <RepositoryHeading name={repository} mode={undefined} />
        {pulls.length === 0 ? (
          <p className="text-muted-foreground">この期間にマージした PR はありません。</p>
        ) : (
          <Comparison summary={summary} />
        )}
      </CardContent>
      {troubled.length > 0 && (
        <section
          className="grid gap-3 border-t px-(--card-spacing) py-4"
          aria-label="戻された・直しを生んだ PR"
        >
          <h3 className="font-medium">戻された・直しを生んだ PR</h3>
          <Pulls repository={repository} pulls={troubled} />
        </section>
      )}
      {pulls.length > 0 && (
        <details className="border-t px-(--card-spacing) py-4">
          <summary className="cursor-pointer font-medium">すべての PR（{pulls.length} 件）</summary>
          <div className="pt-3">
            <Pulls repository={repository} pulls={pulls} />
          </div>
        </details>
      )}
    </Card>
  );
}

function Comparison({ summary }: Readonly<{ summary: RepositoryResults["summary"] }>) {
  return (
    <table className="w-full table-fixed text-left">
      <thead>
        <tr className="align-bottom text-muted-foreground">
          <td className="w-2/5" />
          <th scope="col" className="py-2 pl-3 font-normal">
            自動
          </th>
          <th scope="col" className="py-2 pl-3 font-normal">
            人と進めた
          </th>
        </tr>
      </thead>
      <tbody>
        {MEASURES.map(({ label, of }) => (
          <tr key={label} className="border-t align-top">
            <th scope="row" className="py-2 font-normal">
              {label}
            </th>
            <td className="py-2 pl-3 font-medium tabular-nums">{of(summary.auto)}</td>
            <td className="py-2 pl-3 font-medium tabular-nums">{of(summary.other)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Merged({ summary: { merged, unsettled } }: Readonly<{ summary: ResultSummary }>) {
  return (
    <>
      {merged} 件
      {unsettled > 0 && (
        <span className="block text-xs font-normal text-muted-foreground">
          うち {unsettled} 件は 14 日たっておらず、結果はまだ変わりうる
        </span>
      )}
    </>
  );
}

function AverageCost({ summary }: Readonly<{ summary: ResultSummary }>) {
  const { average_usd, costed, merged, partial } = summary;
  if (merged === 0) return "—";
  if (average_usd === null) return "記録なし";
  return (
    <>
      {formatCost(average_usd)}
      {partial > 0 && " 以上"}
      <span className="block text-xs font-normal text-muted-foreground">
        記録のある {costed} / {merged} 件の平均
      </span>
    </>
  );
}

type PullsProps = { repository: string; pulls: readonly PullResult[] };

function Pulls({ repository, pulls }: Readonly<PullsProps>) {
  return (
    <ul className="grid gap-3">
      {pulls.map((pull) => (
        <li key={pull.pr} className="flex items-start justify-between gap-3">
          <div className="grid min-w-0 gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <GitHubLink repository={repository} number={pull.pr} />
              <Badge variant="outline">{pull.driver === "auto" ? "自動" : "人と進めた"}</Badge>
              {pull.reverted && <Badge variant="destructive">戻された</Badge>}
              {pull.caused_fix && <Badge variant="warning">直しを生んだ</Badge>}
            </div>
            <Details repository={repository} pull={pull} />
          </div>
          <Cost pull={pull} />
        </li>
      ))}
    </ul>
  );
}

function Details({ repository, pull }: Readonly<{ repository: string; pull: PullResult }>) {
  const { job, risk, effort, fix_runs, issue } = pull;
  const facts = [
    formatTime(pull.merged_at),
    job === null ? null : (JOB_WORDS[job] ?? job),
    risk === null ? null : `risk:${risk}`,
    effort === null ? null : `effort:${effort}`,
    fix_runs === 0 ? null : `直しの回 ${fix_runs} 回`,
    issue === null ? null : "Issue ",
  ].filter((fact) => fact !== null);
  return (
    <p className="text-xs text-muted-foreground wrap-anywhere">
      {facts.join("　")}
      {issue !== null && <GitHubLink repository={repository} number={issue} />}
    </p>
  );
}

function Cost({ pull }: Readonly<{ pull: PullResult }>) {
  if (pull.cost_usd === null) {
    return <p className="shrink-0 text-xs text-muted-foreground">費用の記録なし</p>;
  }
  const { tokens, cached_tokens: cached } = pull;
  return (
    <div className="shrink-0 text-right tabular-nums">
      <p>
        {formatCost(pull.cost_usd)}
        {pull.missing_runs > 0 && " 以上"}
      </p>
      {tokens !== null && cached !== null && (
        <p className="text-xs text-muted-foreground">
          {formatCount(tokens)} トークン
          <span className="block">うちキャッシュ {formatCount(cached)}</span>
        </p>
      )}
    </div>
  );
}

/** GitHub は、/issues/ に PR の番号を渡しても PR へ送る */
export function GitHubLink({
  repository,
  number,
}: Readonly<{ repository: string; number: number }>) {
  return (
    <a
      href={`https://github.com/${repository}/issues/${number}`}
      target="_blank"
      rel="noreferrer"
      className="font-medium underline-offset-4 hover:underline"
    >
      #{number}
    </a>
  );
}
