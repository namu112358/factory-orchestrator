import type { LabelWrite } from "../lib/api.ts";
import { formatShortTime } from "../lib/words.ts";

export function PullfrogNote({ repository }: Readonly<{ repository: LabelWrite }>) {
  const { found, labeled_at: at } = repository.pullfrog;
  if (!found) {
    return (
      <p className="text-muted-foreground">
        分かりません（直近の PR と Issue に、Pullfrog の跡がありません）
      </p>
    );
  }
  return (
    <>
      <p>導入されています</p>
      <p className="text-muted-foreground">
        {at === null
          ? "直近の Issue に、Pullfrog が付けたラベルはありません。"
          : `Pullfrog が最後に Issue にラベルを付けた ${formatShortTime(at)}`}
      </p>
      <Overlap repository={repository} />
    </>
  );
}

function Overlap({ repository }: Readonly<{ repository: LabelWrite }>) {
  const { write, changed_at, pullfrog } = repository;
  const since = write === true ? changed_at : null;
  if (since === null || (pullfrog.labeled_at ?? 0) <= since) return null;
  return (
    <p className="text-warning-text">
      「GitHub に付ける」にした後も、Pullfrog がラベルを付けています。Pullfrog の「Label
      issues」を切ってください。
    </p>
  );
}
