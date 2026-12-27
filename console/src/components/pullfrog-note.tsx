import { Badge } from "@/components/ui/badge";

import type { LabelWrite } from "../lib/api.ts";
import { formatTime } from "../lib/words.ts";

export function PullfrogNote({
  pullfrog,
  write,
}: Readonly<Pick<LabelWrite, "pullfrog" | "write">>) {
  const { found, labeled_at: at } = pullfrog;
  if (!found) {
    return (
      <p className="text-sm text-muted-foreground">
        Pullfrog: 分かりません（直近の PR と Issue に、Pullfrog の跡がありません）
      </p>
    );
  }
  return (
    <div className="grid gap-1 text-sm">
      <p className="flex flex-wrap items-center gap-2">
        Pullfrog: 導入されています
        <Badge variant="secondary">推奨: Pullfrog でラベルを付ける</Badge>
      </p>
      <p className="text-muted-foreground">
        {at === null
          ? "直近の Issue に、Pullfrog が付けたラベルはありません。Pullfrog の画面の「Label issues」で付けられます。"
          : `Pullfrog が最後に Issue にラベルを付けた ${formatTime(at)}`}
      </p>
      {write === true && (
        <p className="text-warning-text">
          「GitHub に付ける」になっています。Pullfrog の「Label
          issues」も有効なら、同じ種類のラベルが 2 つ付くことがあります。
        </p>
      )}
    </div>
  );
}
