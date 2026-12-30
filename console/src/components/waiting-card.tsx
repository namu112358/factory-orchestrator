import { Fragment } from "react";

import { HomeCard, HomeLink } from "@/components/home-card";
import { IssueLink } from "@/components/issue-link";
import { Badge } from "@/components/ui/badge";

import type { Hold, RepositoryStatus, Standing } from "../lib/status-api.ts";

const HOLDS = [
  {
    hold: "blocked",
    title: "前提の Issue が閉じるのを待っている",
    note: "閉じると、自動で始まります",
  },
  {
    hold: "overlap",
    title: "同じファイルに触る Issue を待っている",
    note: "相手が全部終わると、自動で始まります",
  },
  {
    hold: "person-pull",
    title: "人の PR が進めている",
    note: "PR をマージするか閉じると進みます",
  },
  {
    hold: "order",
    title: "起動の順番を待っている",
    note: "枠か、起動の回数か、自動で拾う 1 日の数が空くと始まります",
  },
  {
    hold: "unknown",
    title: "理由がまだ分からない",
    note: "次の見直しか、毎時の一覧で分かります",
  },
  {
    hold: "stopped",
    title: "リポジトリを動かしていない",
    note: "「動かし方と枠」の画面で「running」にすると進みます",
  },
] as const satisfies readonly { hold: Hold; title: string; note: string }[];

/** これより多い種類は、畳んで始める（1 つの種類で画面が埋まらないように） */
const MOST_OPEN = 5;

export function WaitingCard({ status }: Readonly<{ status: RepositoryStatus }>) {
  const { repository } = status;
  const waiting = status.issues.filter((issue) => issue.place === "waiting");
  const groups = Map.groupBy(waiting, (issue) => issue.hold ?? "unknown");
  return (
    <HomeCard
      title="始まっていない Issue"
      note={
        <Badge variant={waiting.length > 0 ? "warning" : "secondary"}>{waiting.length} 件</Badge>
      }
      action={<HomeLink to="/status">Issue の状況へ</HomeLink>}
    >
      {waiting.length === 0 && (
        <p className="p-(--card-spacing) text-muted-foreground">待っている Issue はありません。</p>
      )}
      {HOLDS.map(({ hold, title, note }) => {
        const issues = groups.get(hold);
        return (
          issues !== undefined && <Group key={hold} {...{ repository, title, note, issues }} />
        );
      })}
    </HomeCard>
  );
}

type GroupProps = Readonly<{
  repository: string;
  title: string;
  note: string;
  issues: readonly Standing[];
}>;

function Group({ repository, title, note, issues }: GroupProps) {
  return (
    <details className="not-first-of-type:border-t" open={issues.length <= MOST_OPEN}>
      <summary className="cursor-pointer px-(--card-spacing) py-3 wrap-anywhere">
        <span className="font-medium">{title}</span>{" "}
        <Badge variant="warning" className="align-middle">
          {issues.length} 件
        </Badge>
        <span className="block pl-4 text-xs text-muted-foreground">{note}</span>
      </summary>
      <ul className="pr-(--card-spacing) pb-2 pl-9">
        {issues.map((issue) => (
          <li key={issue.issue} className="grid gap-1 py-2.5 not-first:border-t">
            <IssueLink repository={repository} issue={issue} />
            <p className="text-xs text-muted-foreground wrap-anywhere">
              <Reason repository={repository} issue={issue} />
            </p>
          </li>
        ))}
      </ul>
    </details>
  );
}

function Reason({ repository, issue }: Readonly<{ repository: string; issue: Standing }>) {
  if (issue.overlap_with.length === 0) return issue.reasons.join("。");
  return (
    <>
      相手:{" "}
      {issue.overlap_with.map((other, i) => (
        <Fragment key={other}>
          {i > 0 && "・"}
          <IssueLink repository={repository} issue={{ issue: other }} />
        </Fragment>
      ))}
    </>
  );
}
