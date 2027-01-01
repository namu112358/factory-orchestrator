import { useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { Checkbox } from "@/components/ui/checkbox";

import type { ReviewTarget } from "../lib/api.ts";

const CHECKS = [
  "Claude Console で、月の上限を付けた",
  "Claude の契約の usage credits を切ってあるか、上限を付けた（入っていると、枠を超えても従量で続きます）",
  "レビューなど、ほかの有料のサービスにも、上限がある",
] as const;

const LIMITS =
  "費用が増える PR も待たせません。オーケストレーターは額を見ないので、使いすぎは支払い先の上限だけが止めます。後で上限を外すときは、先に「振る舞いの変更」か「すべて」へ戻してください（すぐ戻ります）。";

const wordsOf = (target: ReviewTarget) =>
  target === "irreversible"
    ? {
        name: "不可逆のみ",
        merged:
          "取り消しの PR で元に戻る変更は、守りを弱める PR やリスクの高い PR でも、人が見ないままマージされるようになります。",
      }
    : {
        name: "高危険度のみ",
        merged:
          "守りを弱める PR とリスクの高い PR のほかは、人が見ないままマージされるようになります。",
      };

type Props = Readonly<{
  target: ReviewTarget;
  repository: string;
  pending: boolean;
  onConfirm: () => void;
  onClose: () => void;
}>;

/** 上限が本当にあるかは画面から確かめられないので、支払い先ごとに人が印を付けるまで送らせない */
export function MergeModeConfirm({ target, repository, ...props }: Props) {
  const [checked, setChecked] = useState<readonly string[]>([]);
  const toggle = (check: string) =>
    setChecked((now) =>
      now.includes(check) ? now.filter((one) => one !== check) : [...now, check],
    );
  const { name, merged } = wordsOf(target);
  return (
    <ConfirmDialog
      title={`${repository} を「${name}」にしますか？`}
      description={`${merged}${LIMITS}`}
      action={`「${name}」にする`}
      blocked={checked.length < CHECKS.length}
      {...props}
    >
      <fieldset className="grid gap-3 text-sm">
        <legend className="mb-2 font-medium">確かめたものに、印を付けてください</legend>
        {CHECKS.map((check) => (
          <label key={check} className="flex items-start gap-2">
            <Checkbox
              className="mt-0.5"
              checked={checked.includes(check)}
              onCheckedChange={() => toggle(check)}
            />
            {check}
          </label>
        ))}
      </fieldset>
    </ConfirmDialog>
  );
}
