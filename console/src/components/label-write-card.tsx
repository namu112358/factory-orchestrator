import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { ErrorNote, QueryErrorNote } from "@/components/error-note";
import { LabelWriteDialog } from "@/components/label-write-dialog";
import { PullfrogNote } from "@/components/pullfrog-note";
import { RepositoryHeading } from "@/components/repository-heading";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

import { type LabelWrite, type LabelWrites, labelWritesQuery, saveLabelWrite } from "../lib/api.ts";
import { formatTime, LABEL_WRITE_WORDS } from "../lib/words.ts";

/** 切り替えた時刻は読み直すまで分からない。前の時刻を残すと、Pullfrog の注意（pullfrog-note.tsx）を誤って出す */
const withWrite = (all: LabelWrites, repository: string, write: boolean): LabelWrites => ({
  ...all,
  repositories: all.repositories.map((r) =>
    r.repository === repository ? { ...r, write, changed_by: null, changed_at: null } : r,
  ),
});

type RowProps = Readonly<{ account: string; repository: LabelWrite; canSwitch: boolean }>;

export function LabelWriteCard({ account }: Readonly<{ account: string }>) {
  const { data, error } = useQuery(labelWritesQuery(account));
  if (data === undefined) return <QueryErrorNote error={error} />;
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>GitHub にラベルを付けるか</h2>
        </CardTitle>
        <CardDescription>
          「GitHub
          に付ける」を推奨します。「記録だけ」では、選んだラベルを下の一覧に残すだけで、GitHub
          には付けません。切り替えられるのは、管理する人だけです。次に作られる Issue から効きます。
        </CardDescription>
      </CardHeader>
      <CardContent>
        <QueryErrorNote error={error} />
        {data.repositories.length === 0 && <p>見ているリポジトリがありません。</p>}
        <ul>
          {data.repositories.map((repository) => (
            <li key={repository.repository} className="grid gap-3 py-4 not-first:border-t">
              <Repository account={account} repository={repository} canSwitch={data.admin} />
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

function Repository({ account, repository, canSwitch }: RowProps) {
  const { write, mode, changed_at: at, changed_by: by } = repository;
  return (
    <>
      <RepositoryHeading name={repository.repository} mode={mode} />
      <PullfrogNote repository={repository} />
      {canSwitch ? (
        <Switch account={account} repository={repository} />
      ) : (
        write !== null && <p>{LABEL_WRITE_WORDS[`${write}`]}</p>
      )}
      {write === null && (
        <p className="text-sm text-muted-foreground">
          まだ選んでいません。本体の Worker の環境の値で決まります（無ければ「記録だけ」）。
        </p>
      )}
      {write === true && mode !== "live" && (
        <p className="text-sm">動かし方が「動かす」でないので、今は GitHub に付きません。</p>
      )}
      {at !== null && (
        <p className="text-xs text-muted-foreground">
          {formatTime(at)}　{by}
        </p>
      )}
    </>
  );
}

function Switch({ account, repository }: Omit<RowProps, "canSwitch">) {
  const [asking, setAsking] = useState(false);
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: (write: boolean) =>
      saveLabelWrite(account, { repository: repository.repository, write }),
    onSuccess: (_, write) =>
      queryClient.setQueryData(labelWritesQuery(account).queryKey, (before) =>
        before === undefined ? before : withWrite(before, repository.repository, write),
      ),
    // 待たない。読み直しが遅い・失敗したときも、「記録だけ」に戻せるようにする
    onSettled: () => {
      setAsking(false);
      void queryClient.invalidateQueries({ queryKey: labelWritesQuery(account).queryKey });
    },
  });
  return (
    <>
      <ToggleGroup
        aria-label={`${repository.repository} のラベルの付け方`}
        className="grid w-full grid-cols-2 rounded-lg bg-muted p-1"
        disabled={save.isPending}
        value={repository.write === null ? [] : [`${repository.write}`]}
        onValueChange={([chosen]) => {
          if (chosen === "true") setAsking(true);
          if (chosen === "false") save.mutate(false);
        }}
      >
        {(["false", "true"] as const).map((write) => (
          <ToggleGroupItem
            key={write}
            value={write}
            className="h-10 text-muted-foreground aria-pressed:bg-primary aria-pressed:text-primary-foreground aria-pressed:shadow-sm sm:h-8"
          >
            {LABEL_WRITE_WORDS[write]}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <ErrorNote error={save.error} />
      {asking && (
        <LabelWriteDialog
          repository={repository}
          pending={save.isPending}
          onConfirm={() => save.mutate(true)}
          onClose={() => setAsking(false)}
        />
      )}
    </>
  );
}
