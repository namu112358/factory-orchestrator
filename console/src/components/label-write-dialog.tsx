import { ConfirmDialog } from "@/components/confirm-dialog";

import type { LabelWrite } from "../lib/api.ts";

type Props = {
  repository: LabelWrite;
  pending: boolean;
  onConfirm: () => void;
  onClose: () => void;
};

const WRITES =
  "Claude API が選んだ危険度・手間・優先度のうち、まだ付いていない種類を GitHub に付けます。";

export function LabelWriteDialog({ repository, ...handlers }: Readonly<Props>) {
  const { repository: name, pullfrog } = repository;
  if (!pullfrog.found) {
    return (
      <ConfirmDialog
        title={`${name} の Issue にラベルを付けますか？`}
        description={`${WRITES}Pullfrog が入っているかは分かりません。Pullfrog なども Issue にラベルを付けているなら、先にそちらを切ってください（同じ種類が 2 つ付くことがあります）。`}
        action="付ける"
        {...handlers}
      />
    );
  }
  return (
    <ConfirmDialog
      title={`${name} には Pullfrog が入っています`}
      description="このリポジトリでは、Pullfrog でラベルを付けるのを推奨します。両方が付けると、危険度・手間・優先度に、同じ種類のラベルが 2 つ付くことがあります。"
      warnings={[
        "続けるなら、先に Pullfrog の画面の Automations で「Label issues」を切ってください。",
        `コマンドで切るとき: npx pullfrog@latest config set label.enabled false --repo ${name}`,
      ]}
      action="それでも GitHub に付ける"
      destructive
      {...handlers}
    />
  );
}
