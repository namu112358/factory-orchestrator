import { type QueryKey, useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, type ReactNode, useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { ErrorNote } from "@/components/error-note";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

import { type Connection, disconnect } from "../lib/connections-api.ts";
import { formatTime } from "../lib/words.ts";

/** 「連携」の画面の、外のサービスに共通の部品 */

type Service = Readonly<{
  account: string;
  service: "slack" | "axiom";
  name: string;
  /** 送れない間に止まるもの */
  what: string;
  queryKey: QueryKey;
}>;

type CardProps = Readonly<{
  of: Service;
  description: string;
  connection: Connection & Readonly<{ ready: boolean }>;
  /** 登録した先 */
  shown: ReactNode;
  children: ReactNode;
}>;

/** children: 変えられる人にだけ出す、登録の欄 */
export function ConnectionCard({ of, description, connection, shown, children }: CardProps) {
  const { admin, ready } = connection;
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>{of.name}</h2>
        </CardTitle>
        <CardDescription>
          {description}
          {of.account} のすべてのリポジトリに効きます。
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-6">
        <State of={of} connection={connection} shown={shown} />
        {admin && ready && children}
        {admin && !ready && (
          <p className="text-muted-foreground">
            本体の Worker を配ってから 1 時間以内に、登録できるようになります。
          </p>
        )}
      </CardContent>
    </Card>
  );
}

const SOURCE_WORDS: Record<Connection["source"], string> = {
  stored: "ここで登録した値で動いています。",
  env: "配るときに置いた値で動いています。",
  none: "まだつないでいません。",
  unknown: "今つながっているかは、1 時間以内に出ます。",
};

type StateProps = Readonly<{ of: Service; connection: Connection; shown: ReactNode }>;

function State({ of, connection: { admin, source, stored }, shown }: StateProps) {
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
        {shown}
        <p className="text-xs text-muted-foreground">
          登録 {formatTime(stored.updated_at)}　{stored.updated_by}
        </p>
        {!stored.current && (
          <p className="text-warning-text">
            鍵が替わって使えないので、{of.what}が止まっています。登録し直してください。
          </p>
        )}
      </div>
      {admin && <Disconnect of={of} />}
    </div>
  );
}

function Disconnect({ of }: Readonly<{ of: Service }>) {
  const [asking, setAsking] = useState(false);
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: () => disconnect(of.account, of.service),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: of.queryKey }),
    onSettled: () => setAsking(false),
  });
  return (
    <>
      <Button
        variant="outline"
        className="h-10 sm:h-8"
        aria-label={`${of.name} の登録を消す`}
        onClick={() => setAsking(true)}
      >
        登録を消す
      </Button>
      <ErrorNote error={remove.error} />
      {asking && (
        <ConfirmDialog
          title={`${of.account} の ${of.name} の登録を消しますか？`}
          description={`配るときに置いた値があれば、その値に戻ります。無ければ、${of.what}が止まります。`}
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

type RegistrationProps = Readonly<{
  /** 登録した値で動いているか */
  connected: boolean;
  /** 入力欄を開くボタンの名前 */
  change: string;
  /** 登録の手順（li を並べる） */
  steps: ReactNode;
  children: (close: () => void) => ReactNode;
}>;

/** つながっている間は、入力欄をしまう（もう一度登録が要るように見せない） */
export function Registration({ connected, change, steps, children }: RegistrationProps) {
  const [changing, setChanging] = useState(false);
  if (connected && !changing) {
    return (
      <Button variant="outline" className="h-10 w-fit sm:h-8" onClick={() => setChanging(true)}>
        {change}
      </Button>
    );
  }
  return (
    <div className="grid gap-4">
      <ol className="grid list-decimal gap-3 pl-5">{steps}</ol>
      {children(() => setChanging(false))}
    </div>
  );
}

type FormProps<K extends string> = Readonly<{
  /** 送る欄の名前 */
  names: readonly K[];
  save: (input: Record<K, string>) => Promise<unknown>;
  queryKey: QueryKey;
  onSaved: () => void;
  children: ReactNode;
}>;

const textOf = (value: FormDataEntryValue | null): string =>
  typeof value === "string" ? value.trim() : "";

export function ConnectionForm<K extends string>(props: FormProps<K>) {
  const { names, queryKey, onSaved, children } = props;
  const queryClient = useQueryClient();
  const [problem, setProblem] = useState<Error | null>(null);
  const save = useMutation({
    mutationFn: props.save,
    gcTime: 0,
    onError: setProblem,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey });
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
    // 秘密でない欄は残す（断られたときに、打ち直させない）
    for (const input of form.querySelectorAll<HTMLInputElement>("input[type=password]")) {
      input.value = "";
    }
    setProblem(null);
    save.mutate(
      Object.fromEntries(names.map((name) => [name, textOf(given.get(name))])) as Record<K, string>,
    );
  };
  return (
    <form onSubmit={submit} autoComplete="off">
      <FieldGroup>
        {children}
        <ErrorNote error={problem} />
        <Button type="submit" className="h-10 sm:h-8 sm:w-fit" disabled={save.isPending}>
          {save.isPending ? "確かめています…" : "確かめて登録する"}
        </Button>
        <FieldDescription>
          登録したトークンは、画面に出ません。1 分ほどで、新しい値に切り替わります。
        </FieldDescription>
      </FieldGroup>
    </form>
  );
}

type InputProps = Readonly<{
  name: string;
  label: string;
  hint: string;
  secret?: boolean;
  value?: string | undefined;
}>;

export function ConnectionField({ name, label, hint, secret = false, value }: InputProps) {
  return (
    <Field>
      <FieldLabel htmlFor={name}>{label}</FieldLabel>
      <Input
        className="h-10 text-base sm:h-8 sm:text-sm"
        id={name}
        name={name}
        type={secret ? "password" : "text"}
        defaultValue={value}
        autoComplete="off"
        required
      />
      <FieldDescription>{hint}</FieldDescription>
    </Field>
  );
}
