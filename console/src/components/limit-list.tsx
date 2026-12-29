import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { ErrorNote, QueryErrorNote } from "@/components/error-note";
import { OwnLimit, OwnLimitNote } from "@/components/own-limit";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";

import {
  type LimitRequest,
  type Limits,
  limitsQuery,
  ownLimitsQuery,
  type RepositoryLimits,
  type RepositoryStatus,
  saveLimit,
  type Slot,
  statusQuery,
} from "../lib/api.ts";
import { useSave } from "../lib/use-save.ts";
import { formatShortTime } from "../lib/words.ts";

const WORKS = [
  {
    kind: "implement",
    title: "実装",
    note: "コードを書いている間と、PR の検査とレビューを待つ間",
  },
  {
    kind: "refine-scope",
    title: "リファインメント（自動で進められる Issue）",
    note: "危険度も手間も軽いと見立てた Issue",
  },
  {
    kind: "refine-priority",
    title: "リファインメント（人の判断が要る Issue）",
    note: "危険度か手間が重い Issue と、見立てがまだの Issue",
  },
] as const satisfies readonly { kind: Slot; title: string; note: string }[];
type Work = (typeof WORKS)[number];

const CHOICES = Array.from({ length: 10 }, (_, i) => i + 1);

const withLimit = (all: Limits, { repository, kind, limit }: LimitRequest): Limits => ({
  ...all,
  repositories: all.repositories.map((r) =>
    r.repository === repository ? { ...r, limits: { ...r.limits, [kind]: limit } } : r,
  ),
});

/** 数は 1 人あたりなので、2 人以上なら人ごとの内訳を添える */
function runningWords(status: RepositoryStatus | undefined, kind: Slot): string {
  if (status === undefined || status.read_at === null) return "今の件数は、まだ分かりません";
  const mine = status.issues.filter((issue) => issue.slot === kind);
  const people = [...Map.groupBy(mine, (issue) => issue.owner ?? "担当者なし")];
  const each = people.map(([name, issues]) => `${name} ${issues.length}`).join("・");
  const breakdown = people.length > 1 ? `（${each}）` : "";
  return `今 ${mine.length} 件${breakdown}`;
}

const currentLimitWords = (limit: number | null): string =>
  limit === null ? "今の数は不明" : `今は ${limit} 件まで`;

type Props = Readonly<{ account: string; repository: string }>;

export function LimitList({ account, repository }: Props) {
  const { data, error } = useQuery(limitsQuery(account));
  const status = useQuery(statusQuery(account));
  const row = data?.repositories.find((r) => r.repository === repository);
  // 台帳に行の無いリポジトリには、変える先が無い
  if (data !== undefined && row === undefined) return null;
  return (
    <section className="grid gap-2" aria-label="同時に進める Issue の数">
      <h3 className="flex flex-wrap items-baseline gap-x-2 text-sm font-medium">
        同時に進める Issue の数{" "}
        <span className="text-xs font-normal text-muted-foreground">1 人あたり</span>
      </h3>
      <QueryErrorNote error={error} />
      {data !== undefined && row !== undefined && (
        <Works
          account={account}
          row={row}
          canChange={row.admin}
          total={data.total}
          status={status.data?.repositories.find((r) => r.repository === repository)}
        />
      )}
    </section>
  );
}

type WorksProps = Readonly<{
  account: string;
  row: RepositoryLimits;
  canChange: boolean;
  total: number | null;
  status: RepositoryStatus | undefined;
}>;

function Works({ account, row, canChange, total, status }: WorksProps) {
  const [asking, setAsking] = useState<{ work: Work; limit: number } | null>(null);
  const save = useSave({
    queryKey: limitsQuery(account).queryKey,
    save: (asked: LimitRequest) => saveLimit(account, asked),
    apply: withLimit,
    related: ownLimitsQuery(account).queryKey,
    onDone: () => setAsking(null),
  });
  const { repository, limits } = row;
  const send = (work: Work, limit: number) =>
    save.mutate({ repository, kind: work.kind, limit, shown: limits[work.kind] });
  // 減らすのは、確かめずにすぐ効かせる（費用を抑えるのを待たせない）
  const choose = (work: Work, limit: number) => {
    const now = limits[work.kind];
    if (now !== null && limit < now) send(work, limit);
    else setAsking({ work, limit });
  };
  return (
    <>
      <ul className="rounded-lg border">
        {WORKS.map((work) => (
          <li
            key={work.kind}
            className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 not-first:border-t"
          >
            <div className="min-w-0 flex-1 basis-56">
              <p className="font-medium">{work.title}</p>
              <p className="text-xs text-muted-foreground">{work.note}</p>
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <p className="text-sm text-muted-foreground tabular-nums">
                {runningWords(status, work.kind)}
              </p>
              <Limit
                title={work.title}
                limit={limits[work.kind]}
                disabled={save.isPending}
                onChoose={canChange ? (limit) => choose(work, limit) : null}
              />
              <OwnLimit account={account} row={row} work={work} choices={CHOICES} />
            </div>
          </li>
        ))}
      </ul>
      <ErrorNote error={save.error} />
      <OwnLimitNote account={account} />
      <Notes row={row} canChange={canChange} total={total} />
      {asking !== null && (
        <ConfirmDialog
          title={`${asking.work.title}を、同時に ${asking.limit} 件まで進めますか？`}
          description={`${repository} で、自分の数を選んでいない人は、1 人につき ${asking.limit} 件まで AI が同時に動きます（${currentLimitWords(limits[asking.work.kind])}）。同時に動く数が増えると、Claude の使用量と費用が早く増え、使用量の上限に早く届くことがあります。`}
          action={`${asking.limit} 件にする`}
          pending={save.isPending}
          onConfirm={() => send(asking.work, asking.limit)}
          onClose={() => setAsking(null)}
        />
      )}
    </>
  );
}

function Notes({ row, canChange, total }: Pick<WorksProps, "row" | "canChange" | "total">) {
  const { changed_at: at, changed_by: by } = row;
  return (
    <>
      <p className="text-xs text-muted-foreground">
        既定は、自分の数を選んでいない人の上限です。増やすと、Claude
        の使用量と費用も早く増えます。減らしても、動いている分は最後まで進みます。人が priority:p0
        を付けた Issue は、3 つの仕事を合わせて 1 人 1 件だけ、この数を超えて進みます。
        {total !== null &&
          `このほかに、全部の仕事と全員を合わせて ${total} 件までの上限があります。`}
        {!canChange &&
          "既定を変えられるのは、GitHub でそのリポジトリの Admin の権限を持つ人だけです。"}
      </p>
      {at !== null && (
        <p className="text-xs text-muted-foreground">
          最後に変えた: {formatShortTime(at)}　{by}
        </p>
      )}
    </>
  );
}

type LimitProps = Readonly<{
  title: string;
  limit: number | null;
  disabled: boolean;
  onChoose: ((limit: number) => void) | null;
}>;

function Limit({ title, limit, disabled, onChoose }: LimitProps) {
  if (onChoose === null) {
    return (
      <p className="text-sm tabular-nums">{limit === null ? "既定 不明" : `既定 ${limit} 件`}</p>
    );
  }
  // 環境の値で決めた 10 より大きい数も、今の数として出す
  const listed = limit === null || CHOICES.includes(limit) ? CHOICES : [...CHOICES, limit];
  return (
    <label className="flex items-center gap-1.5 text-sm">
      既定
      <NativeSelect
        aria-label={`${title}の上限`}
        disabled={disabled}
        value={limit ?? ""}
        onChange={(event) => onChoose(Number(event.target.value))}
      >
        {limit === null && (
          <NativeSelectOption value="" disabled>
            不明
          </NativeSelectOption>
        )}
        {listed.map((n) => (
          <NativeSelectOption key={n} value={n}>
            {n} 件
          </NativeSelectOption>
        ))}
      </NativeSelect>
    </label>
  );
}
