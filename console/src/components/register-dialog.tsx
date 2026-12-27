import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";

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

import { type NewPort, savePort } from "../lib/api.ts";
import { KIND_WORDS } from "../lib/words.ts";

/** src/console/core/ports-input.ts の LABEL と同じ形。送る前にブラウザが止める */
const LABEL = String.raw`[A-Za-z0-9][A-Za-z0-9_\-]*`;

const LABEL_SHAPE = new RegExp(`^(?:${LABEL})?$`, "u");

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
          <DialogTitle>起動先を登録</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            {repository}　同じ仕事と順の起動先があれば、上書きします。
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
    </div>
  );
}

function SecretFields() {
  return (
    <>
      <Field>
        <FieldLabel htmlFor="url">起動の URL</FieldLabel>
        <Input className={control} id="url" name="url" type="url" required />
      </Field>
      <Field>
        <FieldLabel htmlFor="token">トークン</FieldLabel>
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
  const [label, setLabel] = useState("");
  const wrong = !LABEL_SHAPE.test(label);
  return (
    <Field data-invalid={wrong}>
      <FieldLabel htmlFor="label">Claude のアカウントを見分ける名前（任意）</FieldLabel>
      <Input
        className={control}
        id="label"
        name="label"
        placeholder="例: main"
        maxLength={32}
        pattern={LABEL}
        value={label}
        onChange={(event) => setLabel(event.target.value)}
        aria-invalid={wrong}
        aria-describedby="label-help label-wrong"
      />
      <p id="label-wrong" role="alert" className="text-sm text-destructive empty:hidden">
        {wrong &&
          "メールアドレスは入りません。英数字で始まり、英数字と - _ だけの短い名前（例: main）にするか、空のままにしてください。"}
      </p>
      <FieldDescription id="label-help">
        自分で決める短い名前です。Claude のアカウントが 1 つで、起動先が 3
        つまでなら、空のままで構いません。それより多いときは、同じアカウントの起動先に同じ名前を付けます。
      </FieldDescription>
    </Field>
  );
}
