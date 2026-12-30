import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { ErrorNote } from "@/components/error-note";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";

import {
  type OwnLimitRequest,
  type OwnLimits,
  limitsQuery,
  ownLimitsQuery,
  type RepositoryLimits,
  saveOwnLimit,
  type Slot,
} from "../lib/api.ts";
import { useSave } from "../lib/use-save.ts";

const withOwnLimit = (all: OwnLimits, { repository, kind, limit }: OwnLimitRequest): OwnLimits => ({
  ...all,
  repositories: all.repositories.map((r) =>
    r.repository === repository ? { ...r, limits: { ...r.limits, [kind]: limit } } : r,
  ),
});

const words = (limit: number | null): string => (limit === null ? "不明" : `${limit} 件`);

type Asked = { repository: string; title: string; now: number | null; next: number | null };

/** next が null なのは、既定に戻すのに、その数がまだ分からないとき */
function confirmWords({ repository, title, now, next }: Asked) {
  const cost =
    "同時に動く数が増えると、Claude の使用量と費用が早く増え、使用量の上限に早く届くことがあります。";
  if (next === null) {
    return {
      title: `${title}の自分の数を、既定に戻しますか？`,
      description: `${repository} の既定の数は、まだ分かりません。今（${words(now)}）より増えることがあります。${cost}`,
      action: "既定に戻す",
    };
  }
  return {
    title: `${title}を、自分の分だけ同時に ${words(next)}まで進めますか？`,
    description: `${repository} で、あなたの Issue を ${words(next)}まで AI が同時に進めます（今は ${words(now)}）。${cost}`,
    action: `${words(next)}にする`,
  };
}

type Props = Readonly<{
  account: string;
  row: RepositoryLimits;
  work: { kind: Slot; title: string };
  choices: readonly number[];
}>;

/** ログインした人が、自分の分だけ選ぶ数。読めない間は出さない（既定は、そのまま使える） */
export function OwnLimit({ account, row, work, choices }: Props) {
  const { data } = useQuery(ownLimitsQuery(account));
  const mine = data?.repositories.find((r) => r.repository === row.repository);
  if (data === undefined || mine === undefined) return null;
  const shared = row.limits[work.kind];
  const own = mine.limits[work.kind];
  return (
    <Choice
      account={account}
      repository={row.repository}
      work={work}
      shared={shared}
      own={own}
      choices={choices.filter(
        (n) => data.registered || n === own || (shared !== null && n <= shared),
      )}
    />
  );
}

type ChoiceProps = Pick<Props, "account" | "work" | "choices"> &
  Readonly<{ repository: string; shared: number | null; own: number | null }>;

function Choice({ account, repository, work, shared, own, choices }: ChoiceProps) {
  const [asking, setAsking] = useState<{ limit: number | null } | null>(null);
  const save = useSave({
    queryKey: ownLimitsQuery(account).queryKey,
    save: (asked: OwnLimitRequest) => saveOwnLimit(account, asked),
    apply: withOwnLimit,
    related: limitsQuery(account).queryKey,
    onDone: () => setAsking(null),
  });
  const now = own ?? shared;
  const send = (limit: number | null) =>
    save.mutate({ repository, kind: work.kind, limit, shown: { own, shared } });
  // 減らすのは、確かめずにすぐ効かせる（既定と同じ決まり）
  const choose = (limit: number | null) => {
    const next = limit ?? shared;
    if (now !== null && next !== null && next <= now) send(limit);
    else setAsking({ limit });
  };
  return (
    <>
      <label className="flex items-center gap-1.5 text-sm">
        自分
        <NativeSelect
          aria-label={`${work.title}の自分の上限`}
          disabled={save.isPending}
          value={own ?? ""}
          onChange={({ target }) => choose(target.value === "" ? null : Number(target.value))}
        >
          <NativeSelectOption value="">既定と同じ（{words(shared)}）</NativeSelectOption>
          {choices.map((n) => (
            <NativeSelectOption key={n} value={n}>
              {n} 件
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </label>
      <ErrorNote error={save.error} />
      {asking !== null && (
        <ConfirmDialog
          {...confirmWords({ repository, title: work.title, now, next: asking.limit ?? shared })}
          pending={save.isPending}
          onConfirm={() => send(asking.limit)}
          onClose={() => setAsking(null)}
        />
      )}
    </>
  );
}

export function OwnLimitNote({ account }: Readonly<{ account: string }>) {
  const { data } = useQuery(ownLimitsQuery(account));
  if (data === undefined) return null;
  return (
    <p className="text-xs text-muted-foreground">
      「自分」は、あなたの Issue
      だけに効きます。担当者・実装を頼んだ人・作った人の順に見て、最初に当たる人の Issue
      と数えます。
      {!data.registered &&
        "既定より多くするには、自分の起動用 API を登録してください（増えた分が、自分の Claude のアカウントで動くようにするため）。"}
    </p>
  );
}
