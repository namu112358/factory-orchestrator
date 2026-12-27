import type { LabelWrite } from "../lib/api.ts";
import { formatTime } from "../lib/words.ts";

export function PullfrogNote({ repository }: Readonly<{ repository: LabelWrite }>) {
  const { found, labeled_at: at } = repository.pullfrog;
  if (!found) {
    return (
      <p className="text-sm text-muted-foreground">
        Pullfrog: 分かりません（直近の PR と Issue に、Pullfrog の跡がありません）
      </p>
    );
  }
  return (
    <div className="grid gap-1 text-sm">
      <p>Pullfrog: 導入されています</p>
      <p className="text-muted-foreground">
        {at === null
          ? "直近の Issue に、Pullfrog が付けたラベルはありません。"
          : `Pullfrog が最後に Issue にラベルを付けた ${formatTime(at)}`}
      </p>
      <Overlap repository={repository} />
    </div>
  );
}

function Overlap({ repository }: Readonly<{ repository: LabelWrite }>) {
  const { write, changed_at: since, pullfrog } = repository;
  const { labeled_at: at } = pullfrog;
  if (write !== true || since === null || at === null || at <= since) return null;
  return (
    <p className="text-warning-text">
      「GitHub に付ける」にした後も、Pullfrog がラベルを付けています。Pullfrog の「Label
      issues」を切ってください。
    </p>
  );
}
