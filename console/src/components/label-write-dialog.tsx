import { ConfirmDialog } from "@/components/confirm-dialog";

import type { LabelWrite } from "../lib/api.ts";

type Props = {
  repository: LabelWrite;
  pending: boolean;
  onConfirm: () => void;
  onClose: () => void;
};

const WRITES =
  "AI（判定用の Routine か Claude API）が選んだ危険度・手間・優先度のうち、まだ付いていない種類を GitHub に付けます。";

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
      title="先に Pullfrog の「Label issues」を切ってください"
      description={`${name} には Pullfrog が入っています。${WRITES}Pullfrog も付けていると、同じ種類のラベルが 2 つ付くことがあります。`}
      warnings={[
        "画面で切る: Pullfrog の画面でこのリポジトリを開き、Automations の「Label issues」をオフにします。",
        `コマンドで切る: npx pullfrog@latest config set label.enabled false --repo ${name}`,
        `切れたかを確かめる（false なら切れています）: npx pullfrog@latest config get label.enabled --repo ${name}`,
      ]}
      action="切ったので、GitHub に付ける"
      {...handlers}
    />
  );
}
