import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardTitle } from "@/components/ui/card";

import type { RepositoryStatus, Standing } from "../lib/api.ts";
import { formatTime, MODE_NOW } from "../lib/words.ts";

const PLACES = [
  { place: "person", title: "人の番" },
  { place: "waiting", title: "着手の待ち" },
  { place: "running", title: "自動で進行中" },
] as const;

/** 毎時の読み取りが 1 回抜けても出さない */
const STALE_MS = 2.5 * 60 * 60 * 1000;

const issueUrl = (repository: string, issue: number): string =>
  `https://github.com/${repository}/issues/${issue}`;

export function StatusCard({ status }: Readonly<{ status: RepositoryStatus }>) {
  const { repository, issues } = status;
  const on = (place: Standing["place"]) => issues.filter((i) => i.place === place);
  return (
    <Card className="gap-0 pb-0">
      <CardContent className="grid gap-2 pb-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="wrap-anywhere">
            <h2>{repository}</h2>
          </CardTitle>
          <Badge variant={status.mode === "live" ? "secondary" : "outline"}>
            {MODE_NOW[status.mode]}
          </Badge>
        </div>
        <Freshness status={status} />
      </CardContent>
      {PLACES.map(({ place, title }) => (
        <Section key={place} title={title} repository={repository} issues={on(place)} />
      ))}
      <Manual repository={repository} issues={on("manual")} />
    </Card>
  );
}

function Freshness({ status }: Readonly<{ status: RepositoryStatus }>) {
  const paused = status.mode === "paused";
  if (status.read_at === null) {
    return (
      <p className="text-muted-foreground">
        {paused
          ? "止めているので、読み取りません。見るには「リポジトリ」の画面で「見るだけ」か「動かす」にします。"
          : "まだ読み取っていません。本体の Worker が毎時読み取ります。"}
      </p>
    );
  }
  const stale = Date.now() - status.read_at > STALE_MS;
  return (
    <>
      {paused && (
        <p className="text-muted-foreground">
          止めているので、一覧は止める前のものです。続けるには「リポジトリ」の画面で「動かす」にします。
        </p>
      )}
      {stale && !paused && (
        <p className="text-destructive">
          毎時の読み取りが止まっています。下の一覧は古い可能性があります。
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        {formatTime(status.read_at)} の一覧　開いている Issue {status.issues.length}{" "}
        件　最後の自動の起動{" "}
        {status.last_fired_at === null ? "なし" : formatTime(status.last_fired_at)}
      </p>
    </>
  );
}

type SectionProps = { title: string; repository: string; issues: readonly Standing[] };

function Section({ title, repository, issues }: Readonly<SectionProps>) {
  if (issues.length === 0) return null;
  return (
    <section className="border-t py-3" aria-label={title}>
      <h3 className="px-4 font-medium">
        {title} {issues.length} 件
      </h3>
      <ul>
        {issues.map((issue) => (
          <li key={issue.issue} className="grid gap-1 px-4 pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <IssueLink repository={repository} issue={issue} />
              <Badge variant={issue.place === "person" ? "destructive" : "outline"}>
                {issue.state}
              </Badge>
            </div>
            <p className="text-muted-foreground wrap-anywhere">{issue.reasons.join("。")}</p>
            <Next issue={issue} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function Next({ issue }: Readonly<{ issue: Standing }>) {
  const who = issue.people.length === 0 ? "" : `（${issue.people.join("・")}）`;
  return (
    <>
      <p className="wrap-anywhere">
        {issue.todo === null ? "次: 自動で進みます" : `次${who}: ${issue.todo}`}
      </p>
      {issue.since !== null && (
        <p className="text-xs text-muted-foreground">{formatTime(issue.since)} から</p>
      )}
    </>
  );
}

function IssueLink({ repository, issue }: Readonly<{ repository: string; issue: Standing }>) {
  return (
    <a
      href={issueUrl(repository, issue.issue)}
      target="_blank"
      rel="noreferrer"
      className="font-medium underline-offset-4 wrap-anywhere hover:underline"
    >
      #{issue.issue} {issue.title}
    </a>
  );
}

/** 件数が多く、理由は数種類なので、いちばん先に片付ける理由ごとにまとめる */
function Manual({ repository, issues }: Readonly<Omit<SectionProps, "title">>) {
  if (issues.length === 0) return null;
  const groups = Map.groupBy(issues, (issue) => issue.reasons[0] ?? "");
  const sorted = [...groups].toSorted(([, a], [, b]) => b.length - a.length);
  return (
    <section className="border-t py-3" aria-label="自動に回っていない">
      <h3 className="px-4 font-medium">自動に回っていない {issues.length} 件</h3>
      {sorted.map(([reason, group]) => (
        <details key={reason} className="px-4 pt-3">
          <summary className="cursor-pointer wrap-anywhere">
            {group.length} 件　{reason}
            <span className="block pl-4">次: {group[0]?.todo}</span>
          </summary>
          <ul className="grid gap-2 pt-2 pl-4">
            {group.map((issue) => (
              <li key={issue.issue}>
                <IssueLink repository={repository} issue={issue} />
                {issue.reasons.length > 1 && (
                  <p className="text-xs text-muted-foreground wrap-anywhere">
                    ほかの理由: {issue.reasons.slice(1).join("。")}
                  </p>
                )}
              </li>
            ))}
          </ul>
        </details>
      ))}
    </section>
  );
}
