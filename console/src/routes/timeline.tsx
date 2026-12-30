import { useInfiniteQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import * as v from "valibot";

import { AccountOnly } from "@/components/account-only";
import { QueryErrorNote } from "@/components/error-note";
import { RepositoryOnly } from "@/components/repository-only";
import { TimelineList } from "@/components/timeline-list";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

import {
  TIMELINE_KINDS,
  type TimelineItem,
  type TimelineKind,
  timelineQuery,
} from "../lib/timeline-api.ts";

const searchSchema = v.object({
  /** 無ければ、すべての種類 */
  kind: v.optional(v.fallback(v.optional(v.picklist(TIMELINE_KINDS)), undefined)),
  /** 右上で選んだリポジトリでなく、アカウントのすべてのリポジトリを出す */
  all: v.optional(v.fallback(v.optional(v.literal(true)), undefined)),
});

export const Route = createFileRoute("/timeline")({
  validateSearch: searchSchema,
  component: () => <AccountOnly>{(account) => <Screen account={account} />}</AccountOnly>,
});

const KIND_WORDS: Record<TimelineKind, string> = {
  run: "起動",
  merge: "マージ",
  mode: "切り替え",
};
const EVERY = "every";
const CHOICES = [
  { value: EVERY, words: "すべて" },
  ...TIMELINE_KINDS.map((kind) => ({ value: kind, words: KIND_WORDS[kind] })),
];

function Screen({ account }: Readonly<{ account: string }>) {
  const { kind, all } = Route.useSearch();
  const shown = { account, kind: kind ?? null };
  return (
    <>
      <Filters />
      {all === true ? (
        <Timeline {...shown} repository={null} />
      ) : (
        <RepositoryOnly>
          {(repository) => <Timeline {...shown} repository={repository} />}
        </RepositoryOnly>
      )}
    </>
  );
}

function Filters() {
  const { kind, all } = Route.useSearch();
  const navigate = Route.useNavigate();
  const choose = ([chosen]: readonly string[]) => {
    // 押してあるものをもう一度押すと、空が来る
    if (chosen === undefined) return;
    const next = TIMELINE_KINDS.find((one) => one === chosen);
    void navigate({ search: (search) => ({ ...search, kind: next }) });
  };
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
      <ToggleGroup
        aria-label="記録の種類"
        className="rounded-lg bg-muted p-1"
        spacing={0}
        value={[kind ?? EVERY]}
        onValueChange={choose}
      >
        {CHOICES.map(({ value, words }) => (
          <ToggleGroupItem
            key={value}
            value={value}
            className="h-10 rounded-md! px-3! text-muted-foreground aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-sm sm:h-8"
          >
            {words}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <Label className="min-h-10 sm:min-h-8">
        <Switch
          checked={all === true}
          onCheckedChange={(on) =>
            void navigate({ search: (search) => ({ ...search, all: on ? true : undefined }) })
          }
        />
        すべてのリポジトリ
      </Label>
    </div>
  );
}

type Props = Readonly<{ account: string; repository: string | null; kind: TimelineKind | null }>;

function Timeline({ account, repository, kind }: Props) {
  const { data, error, hasNextPage, isFetchingNextPage, fetchNextPage } = useInfiniteQuery(
    timelineQuery(account, { repository, kind }),
  );
  const items = data?.pages.flatMap((page) => page.items);
  const reading = error === null && <p className="text-muted-foreground">読み込んでいます…</p>;
  return (
    <>
      <QueryErrorNote error={error} />
      {items === undefined ? (
        reading
      ) : (
        <Records items={items} kind={kind} named={repository === null} />
      )}
      {hasNextPage && (
        <Button
          variant="outline"
          className="justify-self-center"
          disabled={isFetchingNextPage}
          onClick={() => void fetchNextPage()}
        >
          {isFetchingNextPage ? "読み込んでいます…" : "続きを読む"}
        </Button>
      )}
      {(kind === null || kind === "merge") && (
        <p className="text-xs text-muted-foreground">
          マージは毎時足すので、最大で 1 時間ほど遅れて出ます。
        </p>
      )}
    </>
  );
}

type RecordsProps = Readonly<{
  items: readonly TimelineItem[];
  kind: TimelineKind | null;
  named: boolean;
}>;

function Records({ items, kind, named }: RecordsProps) {
  if (items.length === 0) {
    return (
      <p className="text-muted-foreground">
        {kind === null ? "動き" : KIND_WORDS[kind]}の記録は、まだありません。
      </p>
    );
  }
  return (
    <Card className="gap-0 py-0">
      <TimelineList items={items} named={named} />
    </Card>
  );
}
