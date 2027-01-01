import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { ErrorNote, QueryErrorNote } from "@/components/error-note";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

import type { Mode } from "../lib/api.ts";
import {
  type LocalCi,
  type LocalCiMode,
  localCiQuery,
  type LocalCiRequest,
  type RepositoryLocalCi,
  saveLocalCi,
} from "../lib/local-ci-api.ts";
import { rowOf } from "../lib/repository-view.ts";
import { useSave } from "../lib/use-save.ts";
import { formatShortTime, MODE_WORDS } from "../lib/words.ts";

const CHOICES = [
  { mode: "off", sees: "何もしません。" },
  {
    mode: "observe",
    sees: "手元の検査の記録が無い push を断り、記録を PR のコメントに残します。手元と CI の答えを比べるためで、CI は減りません。",
  },
] as const satisfies readonly { mode: LocalCiMode; sees: string }[];

const EFFECTS = [
  "断られるのは、リポジトリの一番上に local-ci.json があり、プラグイン local-ci（か、リポジトリの設定に入れた同じフック）が動くセッションの、記録の無い push だけです。",
  "検査が落ちた記録でも、push は通ります。",
  "記録は PR のコメントに書かれ、公開のリポジトリではだれでも読めます。",
  "CI で流れる検査と、マージの条件は変わりません。",
] as const;

const withMode = (all: LocalCi, { repository, mode }: LocalCiRequest): LocalCi => ({
  ...all,
  repositories: all.repositories.map((r) =>
    r.repository === repository ? { ...r, mode, changed_by: null, changed_at: null } : r,
  ),
});

type Props = Readonly<{ account: string; repository: string; mode: Mode | undefined }>;

/** 手元の検査の記録の扱いを選ぶ（docs/design/console.md の「手元の検査（Local CI）を選ぶ」） */
export function LocalCiChoice({ account, repository, mode }: Props) {
  const { data, error } = useQuery(localCiQuery(account));
  const row = rowOf(data, repository);
  // 台帳に行の無いリポジトリには、変える先が無い
  if (data !== undefined && row === undefined) return null;
  return (
    <section className="grid gap-2" aria-label="手元の検査（Local CI）">
      <h3 className="text-sm font-medium">手元の検査（Local CI）</h3>
      <QueryErrorNote error={error} />
      {row !== undefined && (
        <>
          {/* 前に読めた値が残っていても、読み直しに失敗したら、今の値とは言えない */}
          <Choice account={account} row={row} unread={error !== null} />
          <Notes row={row} mode={mode} />
        </>
      )}
    </section>
  );
}

type ChoiceProps = Readonly<{ account: string; row: RepositoryLocalCi; unread: boolean }>;

function Choice({ account, row: { repository, admin, mode: now }, unread }: ChoiceProps) {
  // shown は、確かめを開いたときの値。開いている間の読み直しで替えると、ほかの人の変更を、断られずに上書きする
  const [asking, setAsking] = useState<LocalCiRequest | null>(null);
  const save = useSave({
    queryKey: localCiQuery(account).queryKey,
    save: (asked: LocalCiRequest) => saveLocalCi(account, asked),
    apply: withMode,
    onDone: () => setAsking(null),
  });
  const choose = (mode: LocalCiMode) => {
    const asked = { repository, mode, shown: now };
    if (mode === "observe") setAsking(asked);
    else save.mutate(asked);
  };
  return (
    <>
      <ToggleGroup
        aria-label={`${repository} の手元の検査`}
        className="grid w-full grid-cols-2 rounded-lg bg-muted p-1"
        disabled={!admin || save.isPending}
        value={unread ? [] : [now]}
        onValueChange={([chosen]) => {
          const to = CHOICES.find(({ mode }) => mode === chosen);
          if (to !== undefined) choose(to.mode);
        }}
      >
        {CHOICES.map(({ mode }) => (
          <ToggleGroupItem
            key={mode}
            value={mode}
            className="h-10 text-muted-foreground aria-pressed:bg-primary aria-pressed:text-primary-foreground aria-pressed:shadow-sm sm:h-8"
          >
            {mode}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <ErrorNote error={save.error} />
      {asking !== null && (
        <ConfirmDialog
          title={`${repository} の手元の検査を「observe」にしますか？`}
          description="手元の検査の記録が無い push が、断られるようになります。"
          warnings={EFFECTS}
          action="「observe」にする"
          pending={save.isPending}
          onConfirm={() => save.mutate(asking)}
          onClose={() => setAsking(null)}
        />
      )}
    </>
  );
}

function Notes({ row, mode }: Readonly<{ row: RepositoryLocalCi; mode: Mode | undefined }>) {
  const { admin, changed_at: at, changed_by: by } = row;
  return (
    <>
      <dl className="grid gap-1 text-xs text-muted-foreground">
        {CHOICES.map(({ mode: name, sees }) => (
          <div key={name}>
            <dt className="inline font-medium">{name}: </dt>
            <dd className="inline">{sees}</dd>
          </div>
        ))}
      </dl>
      {mode === "paused" && (
        <p className="text-xs text-warning-text">
          今の動かし方は「{MODE_WORDS[mode]}」なので、「observe」を選んでいても、「off」と同じです。
        </p>
      )}
      {!admin && (
        <p className="text-xs text-muted-foreground">
          変えられるのは、GitHub でそのリポジトリの Admin の権限を持つ人だけです。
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
