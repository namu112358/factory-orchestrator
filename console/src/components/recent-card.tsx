import { useQuery } from "@tanstack/react-query";

import { QueryErrorNote } from "@/components/error-note";
import { HomeCard, HomeLink } from "@/components/home-card";
import { TimelineList } from "@/components/timeline-list";

import { recentQuery } from "../lib/timeline-api.ts";

const SHOWN = 4;

type Props = Readonly<{ account: string; repository: string }>;

export function RecentCard({ account, repository }: Props) {
  const { data, error } = useQuery(recentQuery(account, repository));
  return (
    <HomeCard
      title="最近の動き"
      note="起動・マージ・切り替え"
      action={<HomeLink to="/timeline">動きの記録へ</HomeLink>}
    >
      <QueryErrorNote error={error} />
      {data === undefined || data.items.length === 0 ? (
        <p className="p-(--card-spacing) text-muted-foreground">{wordsOf(data, error)}</p>
      ) : (
        <TimelineList items={data.items.slice(0, SHOWN)} named={false} />
      )}
    </HomeCard>
  );
}

function wordsOf(data: object | undefined, error: Error | null): string {
  if (data !== undefined) return "まだ記録がありません。";
  return error === null ? "読み込んでいます…" : "最近の動きを読めませんでした。";
}
