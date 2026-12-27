import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";

import { ErrorNote } from "@/components/error-note";
import { LabelTrial } from "@/components/label-trial";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Textarea } from "@/components/ui/textarea";

import {
  type InstructionsVersion,
  labelInstructionsQuery,
  saveLabelInstructions,
} from "../lib/api.ts";
import { formatTime } from "../lib/words.ts";

/** src/console/core/label-instructions.ts の MAX_INSTRUCTIONS と同じ */
const MAX_LENGTH = 8000;

type Props = Readonly<{
  account: string;
  repository: string;
  versions: readonly InstructionsVersion[];
  onClose: () => void;
}>;

export function InstructionsDialog({ account, repository, versions, onClose }: Props) {
  // 開いた後に一覧が読み直されても、読んだ版と前の指示を替えない（ほかの人の直しを、気付かずに上書きしない）
  const [opened] = useState(versions);
  const [current, ...before] = opened;
  const [text, setText] = useState(current?.instructions ?? "");
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: () =>
      saveLabelInstructions(account, {
        repository,
        base: current?.id ?? 0,
        instructions: text.trim(),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: labelInstructionsQuery(account).queryKey });
      onClose();
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    save.mutate();
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="wrap-anywhere">{repository} の指示を直す</DialogTitle>
          <DialogDescription>
            保存した後に見立てる Issue から効きます。前に付けたラベルは変わりません。
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit}>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="instructions">足す指示</FieldLabel>
              <Textarea
                id="instructions"
                className="max-h-[50dvh] min-h-40"
                maxLength={MAX_LENGTH}
                placeholder="例: 決済に触る Issue は、文書だけの変更でも risk:severe にする。"
                value={text}
                onChange={(event) => setText(event.target.value)}
              />
              <FieldDescription>
                空にして保存すると、共通の基準だけに戻ります。秘密の値は書かないでください。
              </FieldDescription>
            </Field>
            <LabelTrial account={account} repository={repository} instructions={text} />
            <History versions={before} onPick={setText} />
            <ErrorNote error={save.error} />
            <Button type="submit" className="h-10 sm:h-8 sm:w-fit" disabled={save.isPending}>
              {save.isPending ? "保存しています…" : "保存する"}
            </Button>
          </FieldGroup>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type HistoryProps = Readonly<{
  versions: readonly InstructionsVersion[];
  onPick: (instructions: string) => void;
}>;

function History({ versions, onPick }: HistoryProps) {
  if (versions.length === 0) return null;
  return (
    <section className="grid gap-2" aria-label="前の指示">
      <h3 className="text-sm font-medium">前の指示</h3>
      <ul className="grid gap-2">
        {versions.map(({ id, instructions, changed_at: at, changed_by: by }) => (
          <li key={id} className="flex items-start justify-between gap-3 text-sm">
            <div className="min-w-0">
              <p className="line-clamp-2 wrap-anywhere">
                {instructions === "" ? "（足した指示なし）" : instructions}
              </p>
              <p className="text-xs text-muted-foreground">
                {formatTime(at)}　{by}
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              className="h-10 sm:h-8"
              aria-label={`${formatTime(at)} の指示を入れる`}
              onClick={() => onPick(instructions)}
            >
              入れる
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
