import {
  CircleAlertIcon,
  CirclePauseIcon,
  ClockIcon,
  type LucideIcon,
  RefreshCwIcon,
  UserIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { RepositoryHeading } from "@/components/repository-heading";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";

import type { RepositoryStatus, Standing } from "../lib/api.ts";
import { formatShortTime } from "../lib/words.ts";

const PLACES = [
  { place: "person", title: "人の番", Icon: UserIcon, tone: "destructive" },
  { place: "waiting", title: "着手の待ち", Icon: ClockIcon, tone: "warning" },
  { place: "running", title: "自動で進行中", Icon: RefreshCwIcon, tone: "success" },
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
        <RepositoryHeading name={repository} mode={status.mode} />
        <Freshness status={status} />
      </CardContent>
      {PLACES.map(({ place, ...look }) => (
        <Section key={place} {...look} repository={repository} issues={on(place)} />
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
          ? "止めているので、読み取りません。見るには「動かし方と枠」の画面で「shadow」か「running」にします。"
          : "まだ読み取っていません。本体の Worker が毎時読み取ります。"}
      </p>
    );
  }
  const stale = Date.now() - status.read_at > STALE_MS;
  return (
    <>
      {paused && (
        <p className="text-muted-foreground">
          止めているので、一覧は止める前のものです。続けるには「動かし方と枠」の画面で「running」にします。
        </p>
      )}
      {stale && !paused && (
        <Stopped>毎時の読み取りが止まっています。下の一覧は古い可能性があります。</Stopped>
      )}
      {!paused && <ReviewsStopped until={status.stopped_until} />}
      <p className="text-xs text-muted-foreground">
        {formatShortTime(status.read_at)} の一覧　開いている Issue {status.issues.length}{" "}
        件　最後の自動の起動{" "}
        {status.last_fired_at === null ? "なし" : formatShortTime(status.last_fired_at)}
      </p>
    </>
  );
}

/** 開いたままの画面で、過ぎた時刻を出し続けないよう、描くたびに今の時刻と比べる */
function ReviewsStopped({ until }: Readonly<{ until: number | null }>) {
  if (until === null || until <= Date.now()) return null;
  return (
    <Stopped>
      見直しが止まっています（GitHub の読みの上限に近いか、届いたため）。
      {formatShortTime(until)} ごろに動き出す見込みです。
    </Stopped>
  );
}

function Stopped({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <p className="flex gap-1.5 font-medium text-destructive">
      <CircleAlertIcon className="mt-0.5 size-4 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

type Tone = "destructive" | "warning" | "success" | "secondary";
type HeadingProps = { title: string; Icon: LucideIcon; tone: Tone; count: number };

function SectionHeading({ title, Icon, tone, count }: Readonly<HeadingProps>) {
  return (
    <h3 className="flex items-center gap-2 font-medium">
      <Badge variant={tone} className="size-6 rounded-md p-0 [&>svg]:size-3.5!">
        <Icon />
      </Badge>
      {title}
      <span className="font-normal text-muted-foreground tabular-nums">{count} 件</span>
    </h3>
  );
}

type IssuesProps = { repository: string; issues: readonly Standing[] };
type SectionProps = IssuesProps & Omit<HeadingProps, "count">;

function Section({ title, Icon, tone, repository, issues }: Readonly<SectionProps>) {
  if (issues.length === 0) return null;
  return (
    <section className="grid gap-1 border-t px-(--card-spacing) py-4" aria-label={title}>
      <SectionHeading title={title} Icon={Icon} tone={tone} count={issues.length} />
      <ul>
        {issues.map((issue) => (
          <li key={issue.issue} className="grid gap-1 py-3 not-first:border-t last:pb-0">
            <div className="flex flex-wrap items-center gap-2">
              <IssueLink repository={repository} issue={issue} />
              <Badge variant={tone}>{issue.state}</Badge>
              {issue.since !== null && (
                <span className="text-xs text-muted-foreground tabular-nums sm:ml-auto">
                  {formatShortTime(issue.since)} から
                </span>
              )}
            </div>
            <Next issue={issue} />
          </li>
        ))}
      </ul>
    </section>
  );
}

/** 人がすることがあれば、それを先に出し、理由は畳む。無ければ、理由だけを出す */
function Next({ issue }: Readonly<{ issue: Standing }>) {
  const who = issue.people.length === 0 ? "" : `（${issue.people.join("・")}）`;
  const reason = issue.reasons.join("。");
  return (
    <>
      {issue.todo !== null && (
        <p className="wrap-anywhere">
          次{who}: {issue.todo}
        </p>
      )}
      {/* 進行中は見出しで分かる。待ちには、人がすることのある Issue も混ざるので書く */}
      {issue.todo === null && issue.place === "waiting" && <p>次: 自動で進みます</p>}
      {issue.retry_at !== null && (
        <p className="text-muted-foreground wrap-anywhere">
          次の動かし直し: {formatShortTime(issue.retry_at)} ごろ（検査が付けば、しません）
        </p>
      )}
      {issue.todo === null ? (
        <p className="text-muted-foreground wrap-anywhere">{reason}</p>
      ) : (
        <details className="text-muted-foreground">
          <summary className="w-fit cursor-pointer text-xs">理由</summary>
          <p className="pt-1 wrap-anywhere">{reason}</p>
        </details>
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
function Manual({ repository, issues }: Readonly<IssuesProps>) {
  if (issues.length === 0) return null;
  const groups = Map.groupBy(issues, (issue) => issue.reasons[0] ?? "");
  const sorted = [...groups].toSorted(([, a], [, b]) => b.length - a.length);
  return (
    <section
      className="grid gap-3 border-t px-(--card-spacing) py-4"
      aria-label="自動に回っていない"
    >
      <SectionHeading
        title="自動に回っていない"
        Icon={CirclePauseIcon}
        tone="secondary"
        count={issues.length}
      />
      {sorted.map(([reason, group]) => (
        <details key={reason} className="rounded-lg border px-3 py-2.5">
          <summary className="cursor-pointer wrap-anywhere">
            {group.length} 件　{reason}
            <span className="block pl-4 text-muted-foreground">次: {group[0]?.todo}</span>
          </summary>
          <ul className="grid gap-2 pt-3 pl-4">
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
