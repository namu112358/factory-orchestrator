import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { ErrorNote, QueryErrorNote } from "@/components/error-note";
import { SettingsCard } from "@/components/settings-card";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

import {
  type AskRoutine,
  askRoutineQuery,
  removeAskRoutine,
  saveAskRoutine,
} from "../lib/ask-routine.ts";
import { useSecretSave } from "../lib/secret-save.ts";
import { ASK_STATE_WORDS, formatShortTime } from "../lib/words.ts";

type AccountProps = Readonly<{ account: string }>;

/** 判定用の Routine（docs/design/console.md の「判定用の Routine」） */
export function AskRoutineCard({ account }: AccountProps) {
  const { data, error } = useQuery(askRoutineQuery(account));
  if (data === undefined) return <QueryErrorNote error={error} />;
  const { admin, ready, routine } = data;
  return (
    <SettingsCard
      title="判定用の Routine"
      description="PR の危なさと、作られた Issue のラベルを、Claude の契約の枠で動く Routine に判定させます。"
      more="登録があれば Routine を先に使い、起動できないときと、20 分で答えが来ないときに、Claude API のキーで判定します。外の人の PR と Issue では、Routine を使いません。登録は、アカウントに 1 つです。リファインメントや実装の Routine とは別に、権限を外したものを作ります（docs/runbooks/console.md の 10）。登録・削除は、管理する人だけです。"
      error={error}
    >
      <div className="grid gap-6">
        {routine === null ? (
          <p>まだ登録していません。Claude API のキーがあれば、そちらで判定します。</p>
        ) : (
          <Registered account={account} routine={routine} admin={admin} />
        )}
        {admin && ready && <RoutineForm account={account} registered={routine !== null} />}
        {admin && !ready && (
          <p className="text-muted-foreground">
            本体の Worker を配ってから 1 時間以内に、登録できるようになります。
          </p>
        )}
      </div>
    </SettingsCard>
  );
}

type Stored = NonNullable<AskRoutine["routine"]>;

function Registered({
  account,
  routine,
  admin,
}: Readonly<{ account: string; routine: Stored; admin: boolean }>) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0">
        <p className="font-medium">トークン …{routine.token_tail}</p>
        <p className="text-xs text-muted-foreground">
          登録 {formatShortTime(routine.updated_at)}　{routine.updated_by}
        </p>
        {!routine.current && (
          <p className="text-warning-text">鍵が替わって使えないので、登録し直してください。</p>
        )}
        <LastAsk last={routine.last} />
      </div>
      {admin && <RemoveButton account={account} />}
    </div>
  );
}

function LastAsk({ last }: Readonly<{ last: Stored["last"] }>) {
  if (last === null) return null;
  const { state, fired_at: at, http_status: status } = last;
  const trouble = state === "failed" || state === "silent";
  return (
    <p className={trouble ? "text-sm text-warning-text" : "text-xs text-muted-foreground"}>
      最後の判定 {formatShortTime(at)}　{ASK_STATE_WORDS[state]}
      {state === "failed" && status !== null && `（${status}）`}
    </p>
  );
}

function RemoveButton({ account }: AccountProps) {
  const [asking, setAsking] = useState(false);
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: () => removeAskRoutine(account),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["account", account] }),
    onSettled: () => setAsking(false),
  });
  return (
    <div className="flex flex-wrap gap-2">
      <Button variant="outline" className="h-10 sm:h-8" onClick={() => setAsking(true)}>
        判定用の Routine を消す
      </Button>
      <ErrorNote error={remove.error} />
      {asking && (
        <ConfirmDialog
          title={`${account} の判定用の Routine を消しますか？`}
          description="Claude API のキーがあれば、そちらで判定します。Routine そのものは Claude に残ります。"
          action="消す"
          destructive
          pending={remove.isPending}
          onConfirm={() => remove.mutate()}
          onClose={() => setAsking(false)}
        />
      )}
    </div>
  );
}

function RoutineForm({ account, registered }: AccountProps & Readonly<{ registered: boolean }>) {
  const { save, problem } = useSecretSave(account, (body: { url: string; token: string }) =>
    saveAskRoutine(account, body),
  );
  const action = registered ? "入れ替える" : "Routine を登録する";
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const [url, token] = [data.get("ask-url"), data.get("ask-token")];
    form.reset();
    if (typeof url === "string" && typeof token === "string")
      save.mutate({ url: url.trim(), token: token.trim() });
  };
  return (
    <form onSubmit={submit} autoComplete="off">
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="ask-url">起動の URL（Fire URL）</FieldLabel>
          <Input
            className="h-10 text-base sm:h-8 sm:text-sm"
            id="ask-url"
            name="ask-url"
            type="url"
            required
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="ask-token">トークン（Token）</FieldLabel>
          <Input
            className="h-10 text-base sm:h-8 sm:text-sm"
            id="ask-token"
            name="ask-token"
            type="password"
            autoComplete="off"
            required
          />
          <FieldDescription>登録した後は、末尾 4 文字しか出ません。</FieldDescription>
        </Field>
        <ErrorNote error={problem} />
        <Button type="submit" className="h-10 sm:h-8 sm:w-fit" disabled={save.isPending}>
          {save.isPending ? "登録しています…" : action}
        </Button>
      </FieldGroup>
    </form>
  );
}
