import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { ErrorNote } from "@/components/error-note";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

import { type Claude, removeClaudeKey, saveClaudeKey } from "../lib/api.ts";
import { formatTime } from "../lib/words.ts";

type Props = Readonly<{ account: string; claude: Claude }>;

export function ClaudeKeyCard({ account, claude }: Props) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>Claude API のキー</h2>
        </CardTitle>
        <CardDescription>
          登録すると、このアカウントのリポジトリに作られた Issue と、リファインメントを終えた Issue
          の題と本文を Claude API
          に送り、危険度・手間・優先度のラベルを選びます。登録・差し替え・削除は、管理する人だけです。
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        <CurrentKey account={account} claude={claude} />
        {claude.admin && claude.ready && <KeyForm account={account} />}
        {claude.admin && !claude.ready && (
          <p className="text-muted-foreground">
            本体の Worker を配ってから 1 時間以内に、登録できるようになります。
          </p>
        )}
      </CardContent>
    </Card>
  );
}

function CurrentKey({ account, claude: { admin, key } }: Props) {
  const [asking, setAsking] = useState(false);
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: () => removeClaudeKey(account),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["account", account] }),
    onSettled: () => setAsking(false),
  });
  if (key === null) return <p>まだ登録していません。</p>;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="font-medium">…{key.key_tail}</p>
          <p className="text-xs text-muted-foreground">
            {formatTime(key.updated_at)}　{key.updated_by}
          </p>
          {!key.current && <p>鍵が替わったので、登録し直してください。</p>}
        </div>
        {admin && (
          <Button variant="outline" className="h-10 sm:h-8" onClick={() => setAsking(true)}>
            消す
          </Button>
        )}
      </div>
      <ErrorNote error={remove.error} />
      {asking && (
        <ConfirmDialog
          title={`${account} の Claude API のキーを消しますか？`}
          description="Issue のラベル付けが止まります。"
          action="消す"
          destructive
          pending={remove.isPending}
          onConfirm={() => remove.mutate()}
          onClose={() => setAsking(false)}
        />
      )}
    </>
  );
}

function KeyForm({ account }: Readonly<{ account: string }>) {
  const queryClient = useQueryClient();
  const [problem, setProblem] = useState<Error | null>(null);
  const save = useMutation({
    mutationFn: (key: string) => saveClaudeKey(account, key),
    gcTime: 0,
    onError: setProblem,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["account", account] }),
    // 送ったキーを、画面の控え（mutation の variables）に残さない。誤りも一緒に消えるので、別に持つ
    onSettled: () => {
      save.reset();
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const key = new FormData(form).get("key");
    form.reset();
    setProblem(null);
    if (typeof key === "string") save.mutate(key.trim());
  };
  return (
    <form onSubmit={submit} autoComplete="off">
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="key">新しいキー</FieldLabel>
          <Input
            className="h-10 text-base sm:h-8 sm:text-sm"
            id="key"
            name="key"
            type="password"
            autoComplete="off"
            required
          />
          <FieldDescription>登録した後は、末尾 4 文字しか出ません。</FieldDescription>
        </Field>
        <ErrorNote error={problem} />
        <Button type="submit" className="h-10 sm:h-8 sm:w-fit" disabled={save.isPending}>
          {save.isPending ? "確かめています…" : "登録する"}
        </Button>
      </FieldGroup>
    </form>
  );
}
