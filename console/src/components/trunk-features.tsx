import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { ErrorNote, QueryErrorNote } from "@/components/error-note";
import { Switch } from "@/components/ui/switch";

import {
  type Mode,
  modesQuery,
  type RepositoryTrunk,
  saveTrunk,
  type Trunk,
  type TrunkFeature,
  trunkQuery,
  type TrunkRequest,
} from "../lib/api.ts";
import { useSave } from "../lib/use-save.ts";
import { formatShortTime, MODE_WORDS } from "../lib/words.ts";

type Feature = {
  feature: TrunkFeature;
  name: string;
  note: string;
  /** null は、確かめずにすぐ送る */
  confirm: { on: string; off: string | null };
};

const FEATURES: readonly Feature[] = [
  {
    feature: "queue",
    name: "マージの列に Trunk を使う",
    note: "切の間は、Mergify の列として動きます。マージの列が無いリポジトリも、入のままにします。",
    confirm: {
      on: "Mergify の列の結果（列で落ちた・外れた）を読まなくなります。マージの列を Trunk に替えたリポジトリだけで入れてください。",
      off: "Mergify の列の結果を読むようになります。Trunk Auto Merge は切になり、もう一度使うには、入れ直しが要ります。",
    },
  },
  {
    feature: "merge-protection",
    name: "Trunk Merge Protection",
    note: ".mergify.yml のマージの決まりをすべて満たしたかを判定し、合否を PR のチェックに付けます。",
    confirm: {
      on: "開いている PR に、合否のチェック Trunk Merge Protection が付くようになります。GitHub でこのチェックを必須にするまで、マージの条件は変わりません。",
      off: "新しい commit に合否が付かなくなり、付いている合否も更新されません。GitHub でこのチェックを必須にしているなら、先に必須から外してください。外さないと、PR をマージできなくなります。Trunk Auto Merge も切になり、もう一度使うには、入れ直しが要ります。",
    },
  },
  {
    feature: "auto-merge",
    name: "Trunk Auto Merge",
    note: "マージの決まりと、.mergify.yml の auto_merge_conditions を満たした PR を、自動で Trunk の列に入れます。切っても、もう列に頼んだ PR は取り消さないので、Trunk の側で外します。",
    confirm: {
      on: "マージの決まりと、.mergify.yml の auto_merge_conditions を満たした PR が、人が操作しなくても Trunk の列に入り、マージされるようになります。先に、Trunk の組織の設定の Bots でこの GitHub App の bot を許し、GitHub でチェック Trunk Merge Protection を必須にしておいてください。",
      off: null,
    },
  },
];

/** 入れても動かない理由（無ければ null） */
function blockedBy(
  feature: TrunkFeature,
  { features, other_queue: other }: Pick<RepositoryTrunk, "features" | "other_queue">,
): string | null {
  if (feature === "queue" && other !== null) {
    return `列のチェック「${other}」を読む設定なので、ここからは変えられません。`;
  }
  if (feature !== "auto-merge") return null;
  if (!features.queue) return "「マージの列に Trunk を使う」を入れると使えます。";
  return features["merge-protection"] ? null : "Trunk Merge Protection を入れると使えます。";
}

/** 動かない間があった Trunk Auto Merge は、サーバーも切にする（src/console/core/trunk.ts の stopsAutoMerge） */
function turned(row: RepositoryTrunk, { feature, on }: TrunkRequest): RepositoryTrunk["features"] {
  const after = { ...row.features, [feature]: on };
  if (feature === "auto-merge") return after;
  const runs = [row.features, after].every(
    (features) => blockedBy("auto-merge", { ...row, features }) === null,
  );
  return { ...after, "auto-merge": after["auto-merge"] && runs };
}

const withFeature = (all: Trunk, asked: TrunkRequest): Trunk => ({
  ...all,
  repositories: all.repositories.map((r) =>
    r.repository === asked.repository
      ? { ...r, features: turned(r, asked), changed_by: null, changed_at: null }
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
        <>
          <MergifyNote row={row} />
          <Switches account={account} row={row} mode={mode} canChange={row.admin} />
        </>
      )}
    </section>
  );
}

type Asked = Readonly<{ feature: Feature; on: boolean }>;

const textOf = ({ feature, on }: Asked): string | null => feature.confirm[on ? "on" : "off"];

type SwitchesProps = Readonly<{
  account: string;
  row: RepositoryTrunk;
  mode: Mode | undefined;
  canChange: boolean;
}>;

function Switches({ account, row, mode, canChange }: SwitchesProps) {
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState<Asked | null>(null);
  const save = useSave({
    queryKey: trunkQuery(account).queryKey,
    save: (asked: TrunkRequest) => saveTrunk(account, asked),
    apply: withFeature,
    onDone: () => {
      setAsking(null);
      // 「推奨するツール」も、マージの列の設定を読む
      void queryClient.invalidateQueries({ queryKey: modesQuery(account).queryKey });
    },
  });
  const { repository } = row;
  const send = ({ feature }: Feature, on: boolean) => save.mutate({ repository, feature, on });
  return (
    <>
      <ul className="rounded-lg border">
        {FEATURES.map((feature) => (
          <FeatureRow
            key={feature.feature}
            feature={feature}
            row={row}
            disabled={!canChange || save.isPending}
            onChange={(on) => {
              if (textOf({ feature, on }) === null) send(feature, on);
              else setAsking({ feature, on });
            }}
          />
        ))}
      </ul>
      <ErrorNote error={save.error} />
      <Notes row={row} mode={mode} canChange={canChange} />
      {asking !== null && (
        <Confirm
          repository={repository}
          asked={asking}
          pending={save.isPending}
          onConfirm={() => send(asking.feature, asking.on)}
          onClose={() => setAsking(null)}
        />
      )}
    </>
  );
}

type ConfirmProps = Readonly<{
  repository: string;
  asked: Asked;
  pending: boolean;
  onConfirm: () => void;
  onClose: () => void;
}>;

function Confirm({ repository, asked: { feature, on }, ...props }: ConfirmProps) {
  const word = on ? "入れ" : "切り";
  return (
    <ConfirmDialog
      title={`${repository} の「${feature.name}」を${word}ますか？`}
      description={textOf({ feature, on })}
      action={on ? "入れる" : "切る"}
      {...props}
    />
  );
}

function MergifyNote({ row }: Readonly<{ row: RepositoryTrunk }>) {
  if (row.features.queue || row.other_queue !== null) return null;
  return (
    <p className="text-sm">
      Mergify の列を使う間は、Trunk の 2 つの機能は要りません。Trunk に移す前に、Mergify
      の答えと比べるときだけ、Trunk Merge Protection を入れます。
    </p>
  );
}

type FeatureRowProps = Readonly<{
  feature: Feature;
  row: RepositoryTrunk;
  disabled: boolean;
  onChange: (on: boolean) => void;
}>;

function FeatureRow({ feature, row, disabled, onChange }: FeatureRowProps) {
  const on = row.features[feature.feature];
  const blocked = blockedBy(feature.feature, row);
  return (
    <li className="flex items-center justify-between gap-4 px-4 py-3 not-first:border-t">
      <div className="min-w-0">
        <p className="font-medium">{feature.name}</p>
        <p className="text-xs text-muted-foreground">{feature.note}</p>
        {blocked !== null && <p className="text-xs text-warning-text">{blocked}</p>}
      </div>
      <Switch
        aria-label={feature.name}
        checked={on}
        // 動かない間も、入のものは切れるようにする
        disabled={disabled || (blocked !== null && !on)}
        onCheckedChange={onChange}
      />
    </li>
  );
}

function Notes({ row, mode, canChange }: Omit<SwitchesProps, "account">) {
  const { changed_at: at, changed_by: by } = row;
  return (
    <>
      <p className="text-xs text-muted-foreground">
        Merge Mode は、人の承認が要る PR を決めます。Trunk Merge Protection
        は、その承認も含めて、マージの決まりを全部満たしたかを見ます。Trunk Auto Merge は、満たした
        PR を Trunk の列に入れます。合否は、入れてから 1 時間以内に、開いている PR に付きます。
        {!canChange && "変えられるのは、GitHub でそのリポジトリの Admin の権限を持つ人だけです。"}
      </p>
      {mode !== undefined && mode !== "live" && (
        <p className="text-xs text-warning-text">
          今の動かし方は「{MODE_WORDS[mode]}」なので、入れても、チェックは付かず、列にも入れません。
        </p>
      )}
      {at !== null && (
        <p className="text-xs text-muted-foreground">
          最後に変えた: {formatShortTime(at)}　{by}
        </p>
      )}
    </>
  );
}
