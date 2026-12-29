import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { ErrorNote, QueryErrorNote } from "@/components/error-note";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

import { ApiError, type AppRequest, appsQuery, loginPath, prepareApp } from "../lib/api.ts";
import { formatTime } from "../lib/words.ts";

export const Route = createFileRoute("/apps")({ component: Apps });

function Apps() {
  const { data, error } = useQuery(appsQuery);
  if (data === undefined) return <QueryErrorNote error={error} />;
  if (!data.admin) {
    return (
      <p className="text-muted-foreground">
        GitHub App を扱えるのは、アカウントを管理する人だけです。
      </p>
    );
  }
  return (
    <>
      {data.apps.length > 0 && (
        <Card className="gap-0 py-0">
          <ul>
            {data.apps.map((app) => (
              <li
                key={app.account}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 not-first:border-t"
              >
                <div className="min-w-0">
                  <p className="font-medium wrap-anywhere">{app.account}</p>
                  <p className="text-xs text-muted-foreground wrap-anywhere">
                    {app.slug}　{formatTime(app.updated_at)}　{app.updated_by}
                  </p>
                </div>
                <a
                  href={loginPath(app.account)}
                  className={buttonVariants({ variant: "outline", className: "h-10 sm:h-8" })}
                >
                  このアカウントでログイン
                </a>
              </li>
            ))}
          </ul>
        </Card>
      )}
      <CreateApp />
    </>
  );
}

/** App Manifest は、ブラウザが GitHub へフォームで送る（管理画面の Worker からは送れない） */
function sendToGitHub({ action, manifest }: { action: string; manifest: string }): void {
  const form = document.createElement("form");
  form.method = "post";
  form.action = action;
  const field = document.createElement("input");
  field.type = "hidden";
  field.name = "manifest";
  field.value = manifest;
  form.append(field);
  document.body.append(form);
  form.submit();
}

function CreateApp() {
  const [personal, setPersonal] = useState(false);
  const create = useMutation({ mutationFn: prepareApp, onSuccess: sendToGitHub });
  const asked: AppRequest | undefined = create.variables;
  const warnings = create.error instanceof ApiError ? create.error.warnings : [];
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const account = new FormData(event.currentTarget).get("account");
    if (typeof account === "string") create.mutate({ account, personal, confirmed: false });
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>GitHub App を作る</h2>
        </CardTitle>
        <CardDescription>
          本体の Worker を配ってから 1 時間以内に、作れるようになります。GitHub
          の画面で「作成」を押すと、ここに戻り、続けて App を入れる画面に進みます。
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit}>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="account">GitHub のアカウントの名前</FieldLabel>
              <Input
                className="h-10 text-base sm:h-8 sm:text-sm"
                id="account"
                name="account"
                autoComplete="off"
                required
              />
            </Field>
            <Field orientation="horizontal">
              <Checkbox id="personal" checked={personal} onCheckedChange={setPersonal} />
              <FieldLabel htmlFor="personal">個人のアカウント</FieldLabel>
            </Field>
            {warnings.length === 0 && <ErrorNote error={create.error} />}
            <Button type="submit" className="h-10 sm:h-8 sm:w-fit" disabled={create.isPending}>
              GitHub App を作る
            </Button>
          </FieldGroup>
        </form>
      </CardContent>
      {warnings.length > 0 && asked !== undefined && (
        <ConfirmDialog
          title={`${asked.account} の GitHub App を作りますか？`}
          description="先に、次の点を確かめてください。"
          warnings={warnings}
          action="このまま作る"
          pending={create.isPending}
          onConfirm={() => create.mutate({ ...asked, confirmed: true })}
          onClose={() => create.reset()}
        />
      )}
    </Card>
  );
}
