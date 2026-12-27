import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { ErrorNote, QueryErrorNote } from "@/components/error-note";
import { Switch } from "@/components/ui/switch";

import {
  type Mode,
  type RepositoryTrunk,
  saveTrunk,
  type Trunk,
  type TrunkFeature,
  trunkQuery,
  type TrunkRequest,
} from "../lib/api.ts";
import { useSave } from "../lib/use-save.ts";
import { formatShortTime } from "../lib/words.ts";

const FEATURES = [
  {
    feature: "merge-protection",
    name: "Trunk Merge Protection",
    note: ".mergify.yml のマージの決まりをすべて満たしたかを判定し、合否を PR のチェックに付けます。",
    confirm: {
      on: "開いている PR に、合否のチェック Trunk Merge Protection が付くようになります。GitHub でこのチェックを必須にするまで、マージの条件は変わりません。",
      off: "新しい commit に合否が付かなくなり、付いている合否も更新されません。GitHub でこのチェックを必須にしているなら、先に必須から外してください。外さないと、PR をマージできなくなります。",
    },
  },
] as const satisfies readonly {
  feature: TrunkFeature;
  name: string;
  note: string;
  confirm: { on: string; off: string };
}[];
type Feature = (typeof FEATURES)[number];

const withFeature = (all: Trunk, { repository, feature, on }: TrunkRequest): Trunk => ({
  ...all,
  repositories: all.repositories.map((r) =>
    r.repository === repository
      ? { ...r, features: { ...r.features, [feature]: on }, changed_by: null, changed_at: null }
      : r,
  ),
});

type Props = Readonly<{ account: string; repository: string; mode: Mode | undefined }>;

export function TrunkFeatures({ account, repository, mode }: Props) {
  const { data, error } = useQuery(trunkQuery(account));
  const row = data?.repositories.find((r) => r.repository === repository);
  // 台帳に行の無いリポジトリには、変える先が無い
  if (data !== undefined && row === undefined) return null;
  return (
    <section className="grid gap-2" aria-label="Trunk 向けの機能">
      <h3 className="text-sm font-medium">Trunk 向けの機能</h3>
      <QueryErrorNote error={error} />
      {data !== undefined && row !== undefined && (
        <Switches account={account} row={row} mode={mode} canChange={data.admin} />
      )}
    </section>
  );
}

type SwitchesProps = Readonly<{
  account: string;
  row: RepositoryTrunk;
  mode: Mode | undefined;
  canChange: boolean;
}>;

function Switches({ account, row, mode, canChange }: SwitchesProps) {
  const [asking, setAsking] = useState<{ feature: Feature; on: boolean } | null>(null);
  const save = useSave({
    queryKey: trunkQuery(account).queryKey,
    save: (asked: TrunkRequest) => saveTrunk(account, asked),
    apply: withFeature,
    onDone: () => setAsking(null),
  });
  const { repository, features } = row;
  return (
    <>
      {row.mergify && (
        <p className="text-sm">
          このリポジトリのマージの列は Mergify です。決まりは Mergify
          が判定するので、下の機能は要りません。Trunk に移す前に、答えを比べるときだけ入れます。
        </p>
      )}
      <ul className="rounded-lg border">
        {FEATURES.map((feature) => (
          <li
            key={feature.feature}
            className="flex items-center justify-between gap-4 px-4 py-3 not-first:border-t"
          >
            <div className="min-w-0">
              <p className="font-medium">{feature.name}</p>
              <p className="text-xs text-muted-foreground">{feature.note}</p>
            </div>
            <Switch
              aria-label={feature.name}
              checked={features[feature.feature]}
              disabled={!canChange || save.isPending}
              onCheckedChange={(on) => setAsking({ feature, on })}
            />
          </li>
        ))}
      </ul>
      <ErrorNote error={save.error} />
      <Notes row={row} mode={mode} canChange={canChange} />
      {asking !== null && (
        <ConfirmDialog
          title={`${repository} の ${asking.feature.name} を${asking.on ? "入れますか" : "切りますか"}？`}
          description={asking.feature.confirm[asking.on ? "on" : "off"]}
          action={asking.on ? "入れる" : "切る"}
          pending={save.isPending}
          onConfirm={() =>
            save.mutate({
              repository,
              feature: asking.feature.feature,
              on: asking.on,
              shown: features[asking.feature.feature],
            })
          }
          onClose={() => setAsking(null)}
        />
      )}
    </>
  );
}

function Notes({ row, mode, canChange }: Omit<SwitchesProps, "account">) {
  const { changed_at: at, changed_by: by } = row;
  return (
    <>
      <p className="text-xs text-muted-foreground">
        Merge Mode は、人の承認が要る PR を決めます。Trunk Merge Protection
        は、その承認も含めて、マージの決まりを全部満たしたかを見ます。入れると、開いている PR には 1
        時間以内に付きます。
        {mode !== undefined && mode !== "live" && "動かし方が running の間だけ動きます。"}
        {!canChange && "変えられるのは、管理する人だけです。"}
      </p>
      {at !== null && (
        <p className="text-xs text-muted-foreground">
          最後に変えた: {formatShortTime(at)}　{by}
        </p>
      )}
    </>
  );
}
