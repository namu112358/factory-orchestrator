import { HomeCard, HomeLink } from "@/components/home-card";
import { IssueLink } from "@/components/issue-link";
import { Badge } from "@/components/ui/badge";

import type { RepositoryStatus, Standing } from "../lib/status-api.ts";

/** ホームに出す件数。残りは「Issue の状況」で見る */
const SHOWN = 4;

/** 前提で待つ Issue は、相手の番号が控えに無いので数えられない。重なりで待つ分だけを数える */
const waitersOf = ({ issue }: Standing, issues: readonly Standing[]): number =>
  issues.filter((other) => other.overlap_with.includes(issue)).length;

export function PersonCard({ status }: Readonly<{ status: RepositoryStatus }>) {
  const { repository, issues } = status;
  // ほかを待たせているものから出す
  const mine = issues
    .filter((issue) => issue.place === "person")
    .map((issue) => ({ issue, waiters: waitersOf(issue, issues) }))
    .toSorted((a, b) => b.waiters - a.waiters);
  return (
    <HomeCard
      title="人の番"
      note={<Badge variant={mine.length > 0 ? "destructive" : "secondary"}>{mine.length} 件</Badge>}
      action={<HomeLink to="/status">Issue の状況へ</HomeLink>}
    >
      {mine.length === 0 && (
        <p className="p-(--card-spacing) text-muted-foreground">人がすることはありません。</p>
      )}
      <ul className="px-(--card-spacing)">
        {mine.slice(0, SHOWN).map(({ issue, waiters }) => (
          <li key={issue.issue} className="grid gap-1 py-3 not-first:border-t">
            <div className="flex flex-wrap items-center gap-2">
              <IssueLink repository={repository} issue={issue} />
              <Badge variant="destructive">{issue.state}</Badge>
            </div>
            <p className="text-xs text-muted-foreground wrap-anywhere">
              {issue.people.length > 0 && `${issue.people.join("・")}: `}
              {issue.todo}
            </p>
            {waiters > 0 && (
              <p className="text-xs">
                同じファイルに触る Issue {waiters} 件が、これが終わるのを待っています
              </p>
            )}
          </li>
        ))}
      </ul>
      {mine.length > SHOWN && (
        <p className="border-t px-(--card-spacing) py-3 text-xs text-muted-foreground">
          ほかに {mine.length - SHOWN} 件あります。
        </p>
      )}
    </HomeCard>
  );
}
