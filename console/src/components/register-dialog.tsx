import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type ChangeEvent, type FormEvent, useState } from "react";

import { ErrorNote } from "@/components/error-note";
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

import { ACCOUNT_NAME_MAX, isAccountName } from "../../../src/dispatch/core/account-name.ts";
import { type NewPort, savePort } from "../lib/api.ts";
import { KIND_WORDS } from "../lib/words.ts";

const LABEL_WRONG =
  "メールアドレスか、英数字と - _ の短い名前（英数字で始まる 32 文字まで。例: main）にするか、空のままにしてください。";

const control = "h-10 text-base sm:h-8 sm:text-sm";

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
        が無いか、上限や失敗でどれも使えないときに使います。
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
      <LabelField />
    </>
  );
}

function LabelField() {
  const [wrong, setWrong] = useState(false);
  const check = (event: ChangeEvent<HTMLInputElement>) => {
    const label = event.target.value.trim();
    const bad = label !== "" && !isAccountName(label);
    event.target.setCustomValidity(bad ? LABEL_WRONG : "");
    if (!bad) setWrong(false);
  };
  return (
    <Field data-invalid={wrong}>
      <FieldLabel htmlFor="label">Claude のアカウント（任意）</FieldLabel>
      <Input
        className={control}
        id="label"
        name="label"
        placeholder="例: me@example.com か main"
        autoCapitalize="none"
        spellCheck={false}
        maxLength={ACCOUNT_NAME_MAX}
        onChange={check}
        onBlur={(event) => setWrong(!event.target.validity.valid)}
        aria-invalid={wrong}
        aria-describedby="label-help label-wrong"
      />
      <p id="label-wrong" role="alert" className="text-sm text-destructive empty:hidden">
        {wrong && LABEL_WRONG}
      </p>
      <FieldDescription id="label-help">
        Claude
        のメールアドレスか、自分で決めた短い名前を入れます。管理する人の画面にも出ます。Claude
        のアカウントが 1 つで、起動用 API が 3
        つまでなら、空のままで構いません。それより多いときは、同じアカウントの起動用 API
        に同じものを入れます。
      </FieldDescription>
    </Field>
  );
}
