import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { ErrorNote, QueryErrorNote } from "@/components/error-note";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

import {
  type MergeMode,
  type MergeModeRequest,
  type MergeModes,
  mergeModesQuery,
  type RepositoryMergeMode,
  saveMergeMode,
} from "../lib/api.ts";
import { useSave } from "../lib/use-save.ts";
import { formatShortTime } from "../lib/words.ts";

const MODES = [
  {
    mode: "hitl",
    label: "慎重型（HITL）",
    merge: "動きが変わる PR は、すべて人が承認するまで待ちます。",
    doubt:
      "計画づくりでも実装でも、動きが変わることで迷ったら、AI は止まって、Issue で人に聞きます。",
  },
  {
    mode: "hotl",
    label: "自律型（HOTL）",
    merge:
      "守りを弱める PR・リスクの高い PR・費用が増える PR だけ、人が承認するまで待ちます。ほかは、検査と AI のレビューが通ればマージします。",
    doubt:
      "計画づくりでも実装でも、AI が根拠を調べて決め、結論を Issue と PR に残します。目的・守り・お金・好みに関わることと、取り消せないことは、人に聞きます。",
  },
] as const satisfies readonly ({ mode: MergeMode } & Record<"label" | "merge" | "doubt", string>)[];

const withMode = (all: MergeModes, { repository, merge_mode }: MergeModeRequest): MergeModes => ({
  ...all,
  repositories: all.repositories.map((r) =>
    r.repository === repository ? { ...r, merge_mode, changed_by: null, changed_at: null } : r,
  ),
});

type Props = Readonly<{ account: string; repository: string }>;

/** マージで人を待つ PR と、AI が迷ったときに決める人を、1 つの設定で選ぶ */
export function MergeModeChoice({ account, repository }: Props) {
  const { data, error } = useQuery(mergeModesQuery(account));
  const row = data?.repositories.find((r) => r.repository === repository);
  // 台帳に行の無いリポジトリには、変える先が無い
  if (data !== undefined && row === undefined) return null;
  return (
    <section className="grid gap-2" aria-label="Merge Mode">
      <h3 className="text-sm font-medium">Merge Mode</h3>
      <QueryErrorNote error={error} />
      {data !== undefined && row !== undefined && (
        <Choice account={account} row={row} canChange={row.admin} />
      )}
    </section>
  );
}

type ChoiceProps = Readonly<{ account: string; row: RepositoryMergeMode; canChange: boolean }>;

function Choice({ account, row, canChange }: ChoiceProps) {
  const [asking, setAsking] = useState(false);
  const save = useSave({
    queryKey: mergeModesQuery(account).queryKey,
    save: (asked: MergeModeRequest) => saveMergeMode(account, asked),
    apply: withMode,
    onDone: () => setAsking(false),
  });
  const { repository, merge_mode: now } = row;
  const send = (mode: MergeMode) => save.mutate({ repository, merge_mode: mode, shown: now });
  return (
    <>
      <ToggleGroup
        aria-label={`${repository} の Merge Mode`}
        className="grid w-full grid-cols-2 rounded-lg bg-muted p-1"
        disabled={!canChange || save.isPending}
        value={now === null ? [] : [now]}
        onValueChange={([chosen]) => {
          if (chosen === "hotl") setAsking(true);
          // 慎重にするのは、確かめずにすぐ効かせる
          if (chosen === "hitl") send("hitl");
        }}
      >
        {MODES.map(({ mode, label }) => (
          <ToggleGroupItem
            key={mode}
            value={mode}
            className="h-10 text-muted-foreground aria-pressed:bg-primary aria-pressed:text-primary-foreground aria-pressed:shadow-sm sm:h-8"
          >
            {label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <ErrorNote error={save.error} />
      {now === null && (
        <p className="text-sm text-muted-foreground">
          まだ選んでいません。選ぶまで、慎重型として動きます。
        </p>
      )}
      <Differences />
      <Notes row={row} canChange={canChange} />
      {asking && (
        <ConfirmDialog
          title={`${repository} を自律型にしますか？`}
          description="守りを弱める PR・リスクの高い PR・費用が増える PR のほかは、人が見ないままマージされるようになります。AI が決めたことは、PR と、版を配る前の一覧で見ます。"
          action="自律型にする"
          pending={save.isPending}
          onConfirm={() => send("hotl")}
          onClose={() => setAsking(false)}
        />
      )}
    </>
  );
}

function Differences() {
  return (
    <dl className="grid gap-3 rounded-lg border px-4 py-3 text-sm">
      {MODES.map(({ mode, label, merge, doubt }) => (
        <div key={mode}>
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

function Notes({ row, canChange }: Pick<ChoiceProps, "row" | "canChange">) {
  const { changed_at: at, changed_by: by } = row;
  return (
    <>
      <p className="text-xs text-muted-foreground">
        マージの止め方は、チェック merge-approval に、開いている PR では 1
        時間以内に出ます。止まるのは、Mergify
        の条件にこのチェックを入れたリポジトリだけです。迷ったときの進め方は、次に始まる AI
        から変わります。
        {!canChange && "変えられるのは、GitHub でそのリポジトリの Admin の権限を持つ人だけです。"}
      </p>
      {at !== null && (
        <p className="text-xs text-muted-foreground">
          最後に変えた: {formatShortTime(at)}　{by}
        </p>
      )}
    </>
  );
}
