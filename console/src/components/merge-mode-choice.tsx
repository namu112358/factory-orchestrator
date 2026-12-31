import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { ErrorNote, QueryErrorNote } from "@/components/error-note";
import { MergeModeConfirm } from "@/components/merge-mode-confirm";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

import {
  type CostsCapped,
  costsCappedQuery,
  type MergeMode,
  type MergeModes,
  mergeModesQuery,
  type RepositoryCostsCapped,
  type RepositoryMergeMode,
  saveCostsCapped,
  saveMergeMode,
} from "../lib/api.ts";
import { useSave } from "../lib/use-save.ts";
import { formatShortTime } from "../lib/words.ts";

const HOTL_DOUBT =
  "計画づくりでも実装でも、AI が根拠を調べて決め、結論を Issue と PR に残します。目的・守り・お金・好みに関わることと、取り消せないことは、人に聞きます。";

/** capped は、書く支払い先の上限の印。null は、触らない（慎重型では効かない） */
const TYPES = [
  {
    type: "hitl",
    mode: "hitl",
    capped: null,
    label: "慎重型（HITL）",
    merge: "動きが変わる PR は、すべて人が承認するまで待ちます。",
    doubt:
      "計画づくりでも実装でも、動きが変わることで迷ったら、AI は止まって、Issue で人に聞きます。",
  },
  {
    type: "hotl",
    mode: "hotl",
    capped: false,
    label: "自律型（HOTL）",
    merge:
      "守りを弱める PR・リスクの高い PR・費用が増える PR だけ、人が承認するまで待ちます。ほかは、検査と AI のレビューが通ればマージします。",
    doubt: HOTL_DOUBT,
  },
  {
    type: "hotl-capped",
    mode: "hotl",
    capped: true,
    label: "自律型（費用は任せる）",
    merge:
      "守りを弱める PR・リスクの高い PR（AI への手順書を変えるものを含む）だけ、人が承認するまで待ちます。費用が増える PR は、支払い先に付けた上限に任せて、待たせません。",
    doubt: "自律型（HOTL）と同じです。",
  },
] as const satisfies readonly ({
  type: string;
  mode: MergeMode;
  capped: boolean | null;
} & Record<"label" | "merge" | "doubt", string>)[];

type Chosen = (typeof TYPES)[number];
type TypeName = Chosen["type"];

/** 今の型。null は、まだ選んでいないか、自律型のうちどちらかを読めない */
function typeOf(mode: MergeMode | null, capped: boolean | undefined): TypeName | null {
  if (mode !== "hotl") return mode;
  if (capped === undefined) return null;
  return capped ? "hotl-capped" : "hotl";
}

type Asked = { repository: string; to: Chosen; shown: MergeMode | null };

const withMode = (all: MergeModes, { repository, to }: Asked): MergeModes => ({
  ...all,
  repositories: all.repositories.map((r) =>
    r.repository === repository
      ? { ...r, merge_mode: to.mode, changed_by: null, changed_at: null }
      : r,
  ),
});

const withCapped = (all: CostsCapped, repository: string, on: boolean): CostsCapped => ({
  ...all,
  repositories: all.repositories.map((r) =>
    r.repository === repository ? { ...r, on, changed_by: null, changed_at: null } : r,
  ),
});

type Props = Readonly<{ account: string; repository: string }>;

/** マージで人を待つ PR と、AI が迷ったときに決める人を、1 つの設定で選ぶ */
export function MergeModeChoice({ account, repository }: Props) {
  const { data, error } = useQuery(mergeModesQuery(account));
  const costs = useQuery(costsCappedQuery(account));
  const row = data?.repositories.find((r) => r.repository === repository);
  // 台帳に行の無いリポジトリには、変える先が無い
  if (data !== undefined && row === undefined) return null;
  // 前に読めた値が残っていても、読み直しに失敗したら、今の値とは言えない
  const capped =
    costs.error === null
      ? costs.data?.repositories.find((r) => r.repository === repository)
      : undefined;
  return (
    <section className="grid gap-2" aria-label="Merge Mode">
      <h3 className="text-sm font-medium">Merge Mode</h3>
      <QueryErrorNote error={error} />
      {row !== undefined && (
        <>
          <Choice account={account} row={row} capped={capped} />
          {costs.error !== null && <CostsUnread mode={row.merge_mode} />}
          <Differences />
          <Notes row={row} capped={capped} />
        </>
      )}
    </section>
  );
}

type RowProps = Readonly<{
  row: RepositoryMergeMode;
  /** 支払い先の上限の印。undefined は、読めないか、まだ読んでいない */
  capped: RepositoryCostsCapped | undefined;
}>;

/** 途中で失敗しても、選んだ型より緩くならないように、印を先に書き、書けなければ型は変えない */
function useSaveType(account: string, onDone: () => void) {
  const queryClient = useQueryClient();
  const { queryKey: costsKey } = costsCappedQuery(account);
  return useSave({
    queryKey: mergeModesQuery(account).queryKey,
    save: async ({ repository, to, shown }: Asked) => {
      const { mode, capped } = to;
      if (capped !== null) {
        await saveCostsCapped(account, { repository, on: capped });
        queryClient.setQueryData(costsKey, (all) => all && withCapped(all, repository, capped));
      }
      await saveMergeMode(account, { repository, merge_mode: mode, shown });
    },
    apply: withMode,
    onDone,
    related: costsKey,
  });
}

function Choice({ account, row, capped }: RowProps & Readonly<{ account: string }>) {
  const [asking, setAsking] = useState<Chosen | null>(null);
  const save = useSaveType(account, () => setAsking(null));
  const { repository, merge_mode: mode } = row;
  const now = typeOf(mode, capped?.on);
  const send = (to: Chosen) => save.mutate({ repository, to, shown: mode });
  const choose = (to: Chosen) => {
    // 待つ PR が増えるほうへ替えるのは、確かめずにすぐ効かせる
    if (to.type === "hitl" || now === "hotl-capped") send(to);
    else setAsking(to);
  };
  return (
    <>
      <TypeToggle
        label={`${repository} の Merge Mode`}
        now={now}
        disabled={!row.admin || save.isPending}
        cappedDisabled={capped === undefined}
        onChoose={choose}
      />
      <ErrorNote error={save.error} />
      {mode === null && (
        <p className="text-sm text-muted-foreground">
          まだ選んでいません。選ぶまで、慎重型として動きます。
        </p>
      )}
      {asking !== null && (
        <MergeModeConfirm
          capped={asking.capped === true}
          repository={repository}
          pending={save.isPending}
          onConfirm={() => send(asking)}
          onClose={() => setAsking(null)}
        />
      )}
    </>
  );
}

type TypeToggleProps = Readonly<{
  label: string;
  now: TypeName | null;
  disabled: boolean;
  /** 「費用は任せる」だけを選べなくする */
  cappedDisabled: boolean;
  onChoose: (to: Chosen) => void;
}>;

function TypeToggle({ label, now, disabled, cappedDisabled, onChoose }: TypeToggleProps) {
  return (
    <ToggleGroup
      aria-label={label}
      className="grid w-full grid-cols-1 rounded-lg bg-muted p-1 lg:grid-cols-3"
      disabled={disabled}
      value={now === null ? [] : [now]}
      onValueChange={([chosen]) => {
        const to = TYPES.find(({ type }) => type === chosen);
        if (to !== undefined) onChoose(to);
      }}
    >
      {TYPES.map((one) => (
        <ToggleGroupItem
          key={one.type}
          value={one.type}
          disabled={cappedDisabled && one.type === "hotl-capped"}
          className="h-10 text-muted-foreground aria-pressed:bg-primary aria-pressed:text-primary-foreground aria-pressed:shadow-sm sm:h-8"
        >
          {one.label}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

function CostsUnread({ mode }: Readonly<{ mode: MergeMode | null }>) {
  return (
    <p className="text-sm text-warning-text">
      支払い先の上限の設定を読めないので、「自律型（費用は任せる）」は、今は選べません。「自律型（HOTL）」への切り替えも、設定を切れずに失敗することがあります。
      {mode === "hotl" && "今は自律型ですが、費用が増える PR を待たせているかは分かりません。"}
    </p>
  );
}

function Differences() {
  return (
    <dl className="grid gap-3 rounded-lg border px-4 py-3 text-sm">
      {TYPES.map(({ type, label, merge, doubt }) => (
        <div key={type}>
          <dt className="font-medium">{label}</dt>
          <dd className="text-muted-foreground">
            マージ: {merge}
            <br />
            迷ったとき: {doubt}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function Notes({ row, capped }: RowProps) {
  return (
    <>
      <p className="text-xs text-muted-foreground">
        マージの止め方は、チェック merge-approval に、開いている PR では 1
        時間以内に出ます。止まるのは、Mergify
        の条件にこのチェックを入れたリポジトリだけです。迷ったときの進め方は、次に始まる AI
        から変わります。
        {!row.admin && "変えられるのは、GitHub でそのリポジトリの Admin の権限を持つ人だけです。"}
      </p>
      <LastChange row={row} capped={capped} />
    </>
  );
}

function LastChange({ row, capped }: RowProps) {
  // 自律型の 2 つの間の切り替えは、印の記録にだけ残る
  const last = (capped?.changed_at ?? 0) > (row.changed_at ?? 0) ? capped : row;
  if (last?.changed_at == null) return null;
  return (
    <p className="text-xs text-muted-foreground">
      最後に変えた: {formatShortTime(last.changed_at)}　{last.changed_by}
    </p>
  );
}
