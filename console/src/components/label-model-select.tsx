import { useMutation, useQueryClient } from "@tanstack/react-query";

import { ErrorNote } from "@/components/error-note";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";

import { type LabelWrite, labelWritesQuery, saveLabelModel } from "../lib/api.ts";
import { LABEL_MODEL_WORDS } from "../lib/words.ts";

type Props = Readonly<{ account: string; repository: LabelWrite; canChange: boolean }>;

const UNSET = "未選択（環境の値か Sonnet 5.6）";

/** 環境の値と同じ書き方で台帳に置いた、画面で選べないモデルも、今の値として出す */
const wordOf = (model: string): string => LABEL_MODEL_WORDS[model] ?? model;

export function LabelModelSelect({ account, repository, canChange }: Props) {
  const { repository: name, model } = repository;
  const queryClient = useQueryClient();
  const { queryKey } = labelWritesQuery(account);
  const save = useMutation({
    mutationFn: (chosen: string) => saveLabelModel(account, { repository: name, model: chosen }),
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  });
  if (!canChange)
    return <p className="text-sm">モデル: {model === null ? UNSET : wordOf(model)}</p>;
  const shown = save.isPending ? save.variables : model;
  const choices = Object.keys(LABEL_MODEL_WORDS);
  return (
    <>
      <label className="flex flex-wrap items-center gap-2 text-sm">
        モデル
        <NativeSelect
          className="max-w-full"
          aria-label={`${name} のラベル付けのモデル`}
          disabled={save.isPending}
          value={shown ?? ""}
          onChange={(event) => save.mutate(event.target.value)}
        >
          {shown === null && (
            <NativeSelectOption value="" disabled>
              {UNSET}
            </NativeSelectOption>
          )}
          {[...new Set([...choices, ...(shown === null ? [] : [shown])])].map((choice) => (
            <NativeSelectOption key={choice} value={choice}>
              {wordOf(choice)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </label>
      <ErrorNote error={save.error} />
    </>
  );
}
