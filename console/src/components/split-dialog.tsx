import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, type RefObject, useRef, useState } from "react";

import { IssueLink } from "@/components/issue-link";
import { LabelBadges } from "@/components/label-badges";
import { Notes } from "@/components/policy-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

import {
  approveSplit,
  type Split,
  splitsOf,
  splitsQuery,
  type SplitWork,
  withBuilding,
} from "../lib/split-api.ts";
import { statusQuery } from "../lib/status-api.ts";
import { formatTime } from "../lib/words.ts";

type Props = Readonly<{
  account: string;
  repository: string;
  split: Split;
  /** 分け終えて、開いたボタンが消えたときに、代わりにフォーカスを戻す所 */
  after: RefObject<HTMLElement | null>;
  onClose: () => void;
}>;

const CHANGED =
  "案が変わっていました。下の新しい案は、まだ認めていません。読んでから、もう一度押してください。";
const DONE =
  "分ける仕事が終わったか、Issue が閉じました。できた Issue は、上の Issue で確かめてください。";
const GONE =
  "認めるのを待つ案は、もうありません（分け終えたか、案を直しているか、Issue が閉じました）。";

function noteOf({ over, started, changed }: Record<"over" | "started" | "changed", boolean>) {
  if (over) return started ? DONE : GONE;
  return changed ? CHANGED : null;
}

/** 進みは今の一覧から読む。案が替わっていれば、押すと断られて新しい案に替わる */
const stageOf = (shown: Split, latest: Split | undefined) =>
  latest?.plan === shown.plan ? latest.stage : "waiting";

/** 断られたら一覧を読み直し、案が替わっていれば、その Issue の新しい案に替える */
function useApprove({ account, repository, split }: Props) {
  // 開いた後に一覧が読み直されても、出ている案を替えない（読んでいない案を認めさせない）
  const [shown, setShown] = useState(split);
  const [changed, setChanged] = useState(false);
  const queryClient = useQueryClient();
  const query = splitsQuery(account);
  const { queryKey } = query;
  const asked = { repository, issue: shown.issue, plan: shown.plan };
  const findLatest = (all = queryClient.getQueryData(queryKey)) =>
    splitsOf(all, repository).find((s) => s.issue === shown.issue);
  const latest = findLatest(useQuery(query).data);
  // ボタンが無効になるのは次の描画からなので、その前の 2 回めはここで止める
  const sending = useRef(false);
  const approve = useMutation({
    mutationFn: () => approveSplit(account, asked),
    onMutate: () => setChanged(false),
    onSuccess: async ({ stage }) => {
      if (stage === "building")
        queryClient.setQueryData(queryKey, (all) => all && withBuilding(all, asked));
      else void queryClient.invalidateQueries({ queryKey: statusQuery(account).queryKey });
      await queryClient.invalidateQueries({ queryKey });
    },
    // 読み直しを待つ間は、ボタンを押せないままにする
    onError: async () => {
      await queryClient.invalidateQueries({ queryKey });
      const next = findLatest();
      if (next === undefined || next.plan === shown.plan) return;
      setShown(next);
      setChanged(true);
    },
    onSettled: () => {
      sending.current = false;
    },
  });
  const press = () => {
    if (sending.current) return;
    sending.current = true;
    approve.mutate();
  };
  const over = latest === undefined || approve.data?.stage === "finished";
  const started = approve.isSuccess || shown.stage !== "waiting";
  const note = noteOf({ over, started, changed });
  return { shown, stage: stageOf(shown, latest), over, note, approve, press };
}

export function SplitDialog(props: Props) {
  const { repository, after, onClose } = props;
  const { shown, stage, over, note, approve, press } = useApprove(props);
  const title = shown.title ?? undefined;
  return (
    <Dialog open onOpenChange={(open) => !open && !approve.isPending && onClose()}>
      <DialogContent
        className="max-h-[92dvh] grid-cols-[minmax(0,1fr)] overflow-y-auto sm:max-w-2xl"
        finalFocus={() => (over ? after.current : true)}
      >
        <DialogHeader>
          <DialogTitle className="pr-8">分割の案</DialogTitle>
          <DialogDescription>
            {shown.children.length} 個の Issue に分けます　{formatTime(shown.proposed_at)}
          </DialogDescription>
          <p>
            <IssueLink repository={repository} issue={{ issue: shown.issue, title }} />
          </p>
        </DialogHeader>
        <Notes note={note} error={approve.error} />
        <Plan split={shown} />
        {!over && <Approve stage={stage} pending={approve.isPending} onApprove={press} />}
      </DialogContent>
    </Dialog>
  );
}

const STAGES = {
  waiting: {
    words:
      "認めると、子の Issue ができ、仕事が動き出します。直してほしいときは、上の Issue に、直す点をコメントします。",
    button: "この案で分ける",
  },
  sending: { words: "認めています。", button: "分けています…" },
  building: { words: "子の Issue を作っています。閉じても進みます。", button: "分けています…" },
  stopped: {
    words: "作っている途中で止まりました。続きから作ると、残りの子ができ、仕事が動き出します。",
    button: "続きから作る",
  },
} as const;

type ApproveProps = Readonly<{ stage: Split["stage"]; pending: boolean; onApprove: () => void }>;

function Approve({ stage, pending, onApprove }: ApproveProps) {
  const { words, button } = STAGES[pending ? "sending" : stage];
  return (
    <div className="grid gap-3 border-t pt-4">
      <p role="status">{words}</p>
      <p className="text-muted-foreground">
        認められるのは、GitHub でこのリポジトリに書き込みの権限がある人だけです。
      </p>
      <Button
        className="h-10 sm:h-8 sm:w-fit"
        disabled={pending || stage === "building"}
        onClick={onApprove}
      >
        {button}
      </Button>
    </div>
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
