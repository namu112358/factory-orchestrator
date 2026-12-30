import { useQuery } from "@tanstack/react-query";
import type { FormEvent } from "react";

import { ClaudeKeyList } from "@/components/claude-key-list";
import { ErrorNote, QueryErrorNote } from "@/components/error-note";
import { SettingsCard } from "@/components/settings-card";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

import { claudeQuery, saveClaudeKey } from "../lib/api.ts";
import { useSecretSave } from "../lib/secret-save.ts";

export function ClaudeKeyCard({ account }: Readonly<{ account: string }>) {
  const { data: claude, error } = useQuery(claudeQuery(account));
  if (claude === undefined) return <QueryErrorNote error={error} />;
  return (
    <SettingsCard
      title="Claude API のキー"
      description="Issue の題と本文を Claude API に送り、危険度・手間・優先度のラベルを選びます。"
      more="送るのは、このアカウントのリポジトリに作られた Issue と、リファインメントを終えた Issue です。複数登録すると、上から順に使い、上限・残高不足・無効で使えないときは次のキーに回ります。作られた Issue のラベルは、判定用の Routine の登録があれば、そちらで先に選びます。登録・並べ替え・削除は、アカウントを管理する人だけです。"
      error={error}
    >
      <div className="grid gap-6">
        <ClaudeKeyList account={account} claude={claude} />
        {claude.admin && claude.ready && <KeyForm account={account} />}
        {claude.admin && !claude.ready && (
          <p className="text-muted-foreground">
            本体の Worker を配ってから 1 時間以内に、登録できるようになります。
          </p>
        )}
      </div>
    </SettingsCard>
  );
}

function KeyForm({ account }: Readonly<{ account: string }>) {
  const { save, problem } = useSecretSave(account, (key: string) => saveClaudeKey(account, key));
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const key = new FormData(form).get("key");
    form.reset();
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
          <FieldDescription>
            登録した後は、末尾 4
            文字しか出ません。組織の上限と残高は、同じ組織のキーでは一緒に尽きるので、フォールバックには別の組織のキーをお勧めします。workspace
            の月の上限だけなら、別の workspace のキーでも避けられます。
          </FieldDescription>
        </Field>
        <ErrorNote error={problem} />
        <Button type="submit" className="h-10 sm:h-8 sm:w-fit" disabled={save.isPending}>
          {save.isPending ? "確かめています…" : "登録する"}
        </Button>
      </FieldGroup>
    </form>
  );
}
