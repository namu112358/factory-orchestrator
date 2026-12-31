import { useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { Checkbox } from "@/components/ui/checkbox";

type Props = Readonly<{
  repository: string;
  pending: boolean;
  onConfirm: () => void;
  onClose: () => void;
}>;

/** 自律型の 2 つは、任せるものが違うので、確かめることも分ける */
export function MergeModeConfirm({ capped, ...props }: Props & Readonly<{ capped: boolean }>) {
  return capped ? <CappedConfirm {...props} /> : <HotlConfirm {...props} />;
}

function HotlConfirm({ repository, ...props }: Props) {
  return (
    <ConfirmDialog
      title={`${repository} を自律型にしますか？`}
      description="守りを弱める PR・リスクの高い PR・費用が増える PR のほかは、人が見ないままマージされるようになります。AI が決めたことは、PR と、版を配る前の一覧で見ます。"
      action="自律型にする"
      {...props}
    />
  );
}

const CHECKS = [
  "Claude Console で、月の上限を付けた",
  "Claude の契約の usage credits を切ってあるか、上限を付けた（入っていると、枠を超えても従量で続きます）",
  "レビューなど、ほかの有料のサービスにも、上限がある",
] as const;

/** 上限が本当にあるかは画面から確かめられないので、支払い先ごとに人が印を付けるまで送らせない */
function CappedConfirm({ repository, ...props }: Props) {
  const [checked, setChecked] = useState<readonly string[]>([]);
  const toggle = (check: string) =>
    setChecked((now) =>
      now.includes(check) ? now.filter((one) => one !== check) : [...now, check],
    );
  return (
    <ConfirmDialog
      title={`${repository} を自律型（費用は任せる）にしますか？`}
      description="守りを弱める PR とリスクの高い PR のほかは、費用が増える PR も、人が見ないままマージされるようになります。オーケストレーターは額を見ないので、使いすぎは支払い先の上限だけが止めます。後で上限を外すときは、先に「自律型（HOTL）」か「慎重型（HITL）」へ戻してください（すぐ戻ります）。"
      action="費用は任せる"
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
