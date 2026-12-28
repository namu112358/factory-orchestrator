import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { FormEvent } from "react";

import { ErrorNote } from "@/components/error-note";
import { control, LabelField } from "@/components/label-field";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";

import { type NewPort, savePort } from "../lib/api.ts";
import { KIND_WORDS } from "../lib/words.ts";

function readPort(form: HTMLFormElement, repository: string): NewPort {
  const data = new FormData(form);
  const text = (name: string): string => {
    const value = data.get(name);
    return typeof value === "string" ? value.trim() : "";
  };
  return {
    repository,
    kind: text("kind"),
    slot: Number(text("slot")) - 1,
    label: text("label"),
    url: text("url"),
    token: text("token"),
  };
}

type Props = { account: string; repository: string; onClose: () => void };

export function RegisterDialog({ account, repository, onClose }: Readonly<Props>) {
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: (port: NewPort) => savePort(account, port),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["account", account] });
      onClose();
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    save.mutate(readPort(event.currentTarget, repository));
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>起動用 API を登録</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            {repository}　Claude の Routine の画面に出る URL とトークンを入れます。Claude の API
            キーではありません。同じ仕事と順の起動用 API があれば、上書きします。
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} autoComplete="off">
          <FieldGroup>
            <PlaceFields />
            <SecretFields />
            <ErrorNote error={save.error} />
            <Button type="submit" className="h-10 sm:h-8" disabled={save.isPending}>
              {save.isPending ? "登録しています…" : "登録する"}
            </Button>
          </FieldGroup>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function PlaceFields() {
  return (
    <div className="grid grid-cols-2 gap-3">
      <Field>
        <FieldLabel htmlFor="kind">仕事</FieldLabel>
        <NativeSelect className="w-full [&>select]:h-10 sm:[&>select]:h-8" id="kind" name="kind">
          {Object.entries(KIND_WORDS).map(([kind, word]) => (
            <NativeSelectOption key={kind} value={kind}>
              {word}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </Field>
      <Field>
        <FieldLabel htmlFor="slot">順（1 が先）</FieldLabel>
        <Input
          className={control}
          id="slot"
          name="slot"
          type="number"
          min={1}
          max={10}
          defaultValue={1}
          required
        />
      </Field>
      <FieldDescription className="col-span-2">
        同じ仕事の起動用 API を、順に試します。フォールバックは、仕事を指定した起動用 API
        が無いか、上限や失敗でどれも使えないときに使います。「実装（小さい Issue）」は、手間が 15
        分未満で、危険度が高くない見込みの Issue に、「直し」は検査やレビューで落ちた PR
        に使い、無ければ「実装」を使います。
      </FieldDescription>
    </div>
  );
}

function SecretFields() {
  return (
    <>
      <Field>
        <FieldLabel htmlFor="url">起動の URL（Fire URL）</FieldLabel>
        <Input className={control} id="url" name="url" type="url" required />
      </Field>
      <Field>
        <FieldLabel htmlFor="token">トークン（Token）</FieldLabel>
        <Input
          className={control}
          id="token"
          name="token"
          type="password"
          autoComplete="off"
          required
        />
        <FieldDescription>登録した後は、末尾 4 文字しか出ません。</FieldDescription>
      </Field>
      <LabelField initial="" />
    </>
  );
}
