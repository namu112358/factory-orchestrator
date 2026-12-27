import { type ChangeEvent, useState } from "react";

import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

import { ACCOUNT_NAME_MAX, isAccountName } from "../../../src/dispatch/core/account-name.ts";

const LABEL_WRONG =
  "メールアドレスか、英数字と - _ の短い名前（英数字で始まる 32 文字まで。例: main）にするか、空のままにしてください。";

export const control = "h-10 text-base sm:h-8 sm:text-sm";

/** Claude のアカウントを見分ける名前の入力欄。登録と、名前だけの変更で使う */
export function LabelField({ initial }: Readonly<{ initial: string }>) {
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
        defaultValue={initial}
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
