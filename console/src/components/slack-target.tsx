import { type QueryKey, useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useId } from "react";

import { ErrorNote } from "@/components/error-note";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

import { testSlack } from "../lib/connections-api.ts";

type Props = Readonly<{
  /** 欄の名前（読み上げと、並んだ欄の見分け） */
  label: string;
  placeholder: string;
  value: string | null;
  /** 登録が無いときに使われる、配るときに置いた値 */
  placed?: string | undefined;
  /** 空にして保存すると null（登録を消す） */
  save: (value: string | null) => Promise<unknown>;
  queryKey: QueryKey;
}>;

/** Slack の宛先の ID を 1 つ、直して保存する */
export function SlackTarget({ label, placeholder, value, placed, save, queryKey }: Props) {
  const id = useId();
  const queryClient = useQueryClient();
  const saving = useMutation({
    mutationFn: save,
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const given = new FormData(event.currentTarget).get("target");
    const next = typeof given === "string" && given.trim() !== "" ? given.trim() : null;
    if (next !== value) saving.mutate(next);
  };
  return (
    <form onSubmit={submit} className="grid gap-2" autoComplete="off">
      <label htmlFor={id} className="text-sm font-medium wrap-anywhere">
        {label}
      </label>
      <div className="flex gap-2">
        {/* 保存した値を読み直したら、欄も作り直す */}
        <Input
          key={value ?? ""}
          id={id}
          name="target"
          defaultValue={value ?? ""}
          placeholder={placeholder}
          className="h-10 text-base sm:h-8 sm:max-w-60 sm:text-sm"
        />
        <Button type="submit" className="h-10 sm:h-8" disabled={saving.isPending}>
          保存
        </Button>
      </div>
      {value === null && placed !== undefined && (
        <p className="text-xs text-muted-foreground">
          配るときに置いた {placed} を使っています。ここで登録すると、登録が先に使われます。
        </p>
      )}
      <ErrorNote error={saving.error} />
      {saving.isSuccess && (
        <p role="status" className="text-xs text-muted-foreground">
          保存しました。1 分ほどで効きます。
        </p>
      )}
    </form>
  );
}

type TestProps = Readonly<{ account: string; repository: string | null; label: string }>;

/** 保存した宛先に、1 通だけ試しに送る */
export function SlackTest({ account, repository, label }: TestProps) {
  const test = useMutation({ mutationFn: () => testSlack(account, repository) });
  return (
    <div className="grid gap-2">
      <Button
        variant="outline"
        className="h-10 w-fit sm:h-8"
        aria-label={label}
        disabled={test.isPending}
        onClick={() => test.mutate()}
      >
        {test.isPending ? "送っています…" : "テスト送信"}
      </Button>
      <ErrorNote error={test.error} />
      {test.isSuccess && (
        <p role="status" className="text-sm">
          送りました。Slack を確かめてください。
        </p>
      )}
    </div>
  );
}
