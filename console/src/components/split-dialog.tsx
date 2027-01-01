import type { ReactNode } from "react";

import { IssueLink } from "@/components/issue-link";
import { LabelBadges } from "@/components/label-badges";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

import type { Split, SplitWork } from "../lib/split-api.ts";
import { formatTime } from "../lib/words.ts";

type Props = Readonly<{ repository: string; split: Split; onClose: () => void }>;

/** split は開いたときの案のまま渡す（読んでいる途中で、中身と、認めるコメントの番号が入れ替わらないように） */
export function SplitDialog({ repository, split, onClose }: Props) {
  const title = split.title ?? undefined;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[92dvh] grid-cols-[minmax(0,1fr)] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="pr-8">分割の案</DialogTitle>
          <DialogDescription>
            {split.children.length} 個の Issue に分けます　{formatTime(split.proposed_at)}
          </DialogDescription>
          <p>
            <IssueLink repository={repository} issue={{ issue: split.issue, title }} />
          </p>
        </DialogHeader>
        <Plan split={split} />
        <div className="grid gap-2 border-t pt-4">
          <p>
            認めるときは、上の Issue に、次の 1 行だけをコメントします（GitHub
            に書き込みの権限がある人だけ）。直してほしいときは、直す点をコメントします。
          </p>
          <code className="w-fit rounded-md bg-muted px-2 py-1">/split {split.plan}</code>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** covers の by で、元の Issue に残す仕事を指す名前（src/flow/core/split.ts の REST） */
const REST = "rest";

function Plan({ split: { children, rest, covers } }: Readonly<{ split: Split }>) {
  const names = (keys: readonly string[]) =>
    keys
      .map((key) => (key === REST ? "この Issue" : children.findIndex((c) => c.key === key) + 1))
      .join("・");
  return (
    <div className="grid gap-4 wrap-anywhere">
      <ol className="grid gap-3">
        {children.map((child, at) => (
          <li key={child.key} className="grid gap-1.5 rounded-lg border px-3 py-2.5">
            <p className="font-medium">
              {at + 1}. {child.title}
            </p>
            <p className="flex flex-wrap gap-1.5">
              <LabelBadges labels={`${child.risk},${child.effort}`} />
            </p>
            {child.after.length > 0 && <p>先に終わる必要のある子: {names(child.after)}</p>}
            <Folded summary={`${at + 1} の中身`}>
              <Work work={child} />
            </Folded>
          </li>
        ))}
      </ol>
      {rest !== null && (
        <Folded summary="この Issue に残す仕事">
          <Work work={rest} />
        </Folded>
      )}
      <Folded summary="元の受入条件の割り当て">
        <Items items={covers.map(({ criterion, by }) => `${criterion} → ${names(by)}`)} />
      </Folded>
    </div>
  );
}

function Folded({ summary, children }: Readonly<{ summary: string; children: ReactNode }>) {
  return (
    <details>
      <summary className="w-fit cursor-pointer text-muted-foreground">{summary}</summary>
      <div className="grid gap-2 pt-2">{children}</div>
    </details>
  );
}

function Work({ work: { goal, tasks, acceptance } }: Readonly<{ work: SplitWork }>) {
  return (
    <>
      <h4 className="font-medium">目的</h4>
      <p className="whitespace-pre-wrap">{goal}</p>
      <h4 className="font-medium">すること</h4>
      <Items items={tasks} />
      <h4 className="font-medium">受入条件</h4>
      <Items items={acceptance} />
    </>
  );
}

const Items = ({ items }: Readonly<{ items: readonly string[] }>) => (
  <ul className="grid list-disc gap-1 pl-5">
    {items.map((item, at) => (
      <li key={at}>{item}</li>
    ))}
  </ul>
);
