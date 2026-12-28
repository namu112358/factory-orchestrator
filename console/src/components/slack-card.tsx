import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { ErrorNote, QueryErrorNote } from "@/components/error-note";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

import { connectSlack, disconnectSlack, type Slack, slackQuery } from "../lib/connections-api.ts";
import { formatTime } from "../lib/words.ts";

export function SlackCard({ account }: Readonly<{ account: string }>) {
  const { data, error } = useQuery(slackQuery(account));
  if (data === undefined) return <QueryErrorNote error={error} />;
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>Slack</h2>
        </CardTitle>
        <CardDescription>
          人の番になった Issue を担当者に DM で知らせ、1 時間ごとのまとめをチャンネルに出します。
          {account} のすべてのリポジトリに効きます。
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-6">
        <State account={account} slack={data} />
        {data.admin && data.ready && <Connect account={account} slack={data} />}
        {data.admin && !data.ready && (
          <p className="text-muted-foreground">
            本体の Worker を配ってから 1 時間以内に、登録できるようになります。
          </p>
        )}
      </CardContent>
    </Card>
  );
}

type Props = Readonly<{ account: string; slack: Slack }>;

const SOURCE_WORDS: Record<Slack["source"], string> = {
  stored: "ここで登録した値で動いています。",
  env: "配るときに置いた値で動いています。",
  none: "まだつないでいません。",
  unknown: "今つながっているかは、1 時間以内に出ます。",
};

function State({ account, slack: { admin, source, stored } }: Props) {
  if (stored === null) {
    return (
      <p>
        {SOURCE_WORDS[source]}
        {source === "env" && admin && "ここで登録すると、登録した値に切り替わります。"}
        {!admin && "登録できるのは、この画面に出ているリポジトリの Admin と、管理する人です。"}
      </p>
    );
  }
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0">
        <p className="font-medium wrap-anywhere">
          {stored.shown.team}（{stored.shown.bot}）
        </p>
        <p className="text-xs text-muted-foreground">
          登録 {formatTime(stored.updated_at)}　{stored.updated_by}
        </p>
        {!stored.current && (
          <p className="text-warning-text">
            鍵が替わって使えないので、知らせが止まっています。登録し直してください。
          </p>
        )}
      </div>
      {admin && <Disconnect account={account} />}
    </div>
  );
}

function Disconnect({ account }: Readonly<{ account: string }>) {
  const [asking, setAsking] = useState(false);
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: () => disconnectSlack(account),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: slackQuery(account).queryKey }),
    onSettled: () => setAsking(false),
  });
  return (
    <>
      <Button variant="outline" className="h-10 sm:h-8" onClick={() => setAsking(true)}>
        登録を消す
      </Button>
      <ErrorNote error={remove.error} />
      {asking && (
        <ConfirmDialog
          title={`${account} の Slack の登録を消しますか？`}
          description="配るときに置いた値があれば、その値に戻ります。無ければ、Slack への知らせが止まります。"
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

/** つながっている間は、入力欄をしまう（もう一度登録が要るように見せない） */
function Connect({ account, slack: { create_url: createUrl, stored } }: Props) {
  const [changing, setChanging] = useState(false);
  if (stored?.current === true && !changing) {
    return (
      <Button variant="outline" className="h-10 w-fit sm:h-8" onClick={() => setChanging(true)}>
        トークンを替える
      </Button>
    );
  }
  return (
    <div className="grid gap-4">
      <ol className="grid list-decimal gap-3 pl-5">
        <li>
          Slack の App を作り、ワークスペースに入れます。権限とボタンの設定は入れてあります。
          {createUrl === null ? (
            <p className="text-muted-foreground">
              本体の Worker の URL がまだ分からないので、作成の画面を開けません。
            </p>
          ) : (
            <p className="pt-2">
              <a
                href={createUrl}
                target="_blank"
                rel="noreferrer"
                className={buttonVariants({ variant: "outline", className: "h-10 sm:h-8" })}
              >
                Slack の App を作る
              </a>
            </p>
          )}
        </li>
        <li>できた App の画面から、次の 2 つを写して登録します。</li>
      </ol>
      <SlackForm account={account} onSaved={() => setChanging(false)} />
    </div>
  );
}

type FormProps = Readonly<{ account: string; onSaved: () => void }>;

function SlackForm({ account, onSaved }: FormProps) {
  const queryClient = useQueryClient();
  const [problem, setProblem] = useState<Error | null>(null);
  const save = useMutation({
    mutationFn: (input: Parameters<typeof connectSlack>[1]) => connectSlack(account, input),
    gcTime: 0,
    onError: setProblem,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: slackQuery(account).queryKey });
      onSaved();
    },
    // 送った値を、画面の控え（mutation の variables）に残さない。誤りも一緒に消えるので、別に持つ
    onSettled: () => {
      save.reset();
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const given = new FormData(form);
    const [token, secret] = [given.get("bot_token"), given.get("signing_secret")];
    form.reset();
    setProblem(null);
    if (typeof token === "string" && typeof secret === "string") {
      save.mutate({ bot_token: token.trim(), signing_secret: secret.trim() });
    }
  };
  return (
    <form onSubmit={submit} autoComplete="off">
      <FieldGroup>
        <SecretField
          name="bot_token"
          label="Bot User OAuth Token"
          hint="「OAuth & Permissions」にある、xoxb- で始まる値です。"
        />
        <SecretField
          name="signing_secret"
          label="Signing Secret"
          hint="「Basic Information」にあります。DM のボタンを押した人を確かめるのに使います。"
        />
        <ErrorNote error={problem} />
        <Button type="submit" className="h-10 sm:h-8 sm:w-fit" disabled={save.isPending}>
          {save.isPending ? "確かめています…" : "確かめて登録する"}
        </Button>
        <FieldDescription>
          登録した値は、画面に出ません。1 分ほどで、新しい値に切り替わります。
        </FieldDescription>
      </FieldGroup>
    </form>
  );
}

type SecretProps = Readonly<{ name: string; label: string; hint: string }>;

function SecretField({ name, label, hint }: SecretProps) {
  return (
    <Field>
      <FieldLabel htmlFor={name}>{label}</FieldLabel>
      <Input
        className="h-10 text-base sm:h-8 sm:text-sm"
        id={name}
        name={name}
        type="password"
        autoComplete="off"
        required
      />
      <FieldDescription>{hint}</FieldDescription>
    </Field>
  );
}
