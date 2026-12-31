import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type RefObject, useEffect, useRef, useState } from "react";

import { ErrorNote } from "@/components/error-note";
import { IssueLink } from "@/components/issue-link";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

import { ApiError } from "../lib/api.ts";
import { approvePolicy, policiesQuery, type Proposal } from "../lib/policy-api.ts";
import { formatTime } from "../lib/words.ts";

type Props = Readonly<{
  account: string;
  repository: string;
  title: string | undefined;
  admin: boolean;
  proposal: Proposal;
  /** 承認すると開いたボタンが消えるので、代わりにフォーカスを戻す所 */
  after: RefObject<HTMLElement | null>;
  onClose: () => void;
}>;

const CHANGED =
  "案が替わっていたので、承認していません。下の新しい案を読んでから、もう一度承認してください。";
const GONE =
  "承認していません。案が消えたか、Issue が閉じたか、別の案が承認されたため、待っている案はもうありません。";
const NOT_COMMENTED =
  "承認しました。承認は有効ですが、Issue へのコメントはまだ書けていません（GitHub の一時の失敗か、動かし方が「running」でないため）。もう一度押すと、続きから書きます。";

/** 今の案と違う（409）と断られたら、一覧を読み直して、その Issue の新しい案に替える */
function useApprove({ account, repository, proposal, onClose }: Props) {
  // 開いた後に一覧が読み直されても、出ている文を替えない（読んでいない文を承認させない）
  const [shown, setShown] = useState(proposal);
  const [note, setNote] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const { queryKey } = policiesQuery(account);
  const reread = async () => {
    await queryClient.invalidateQueries({ queryKey });
    const listed = queryClient.getQueryData(queryKey)?.repositories;
    const latest = listed
      ?.find((r) => r.repository === repository)
      ?.proposals.find((p) => p.issue === shown.issue);
    if (latest === undefined) setNote(GONE);
    else if (latest.text !== shown.text) {
      setShown(latest);
      setNote(CHANGED);
    }
  };
  const approve = useMutation({
    mutationFn: () => approvePolicy(account, { repository, issue: shown.issue, text: shown.text }),
    onMutate: () => setNote(null),
    onSuccess: async ({ commented }) => {
      await queryClient.invalidateQueries({ queryKey });
      if (commented) onClose();
      else setNote(NOT_COMMENTED);
    },
    // 読み直しを待つ間は、ボタンを押せないままにする
    onError: (error) => (error instanceof ApiError && error.status === 409 ? reread() : undefined),
  });
  return { shown, note, approve };
}

export function PolicyDialog(props: Props) {
  const { repository, title, admin, after, onClose } = props;
  const { shown, note, approve } = useApprove(props);
  // finalFocus は初めに描いたときの関数が呼ばれるので、今の姿は ref から読ませる
  const sent = useRef(false);
  const notes = useRef<HTMLDivElement>(null);
  const told = note !== null || approve.error !== null;
  // 押したボタンは案の下にある。替わった案を、知らせから順に読めるようにする
  useEffect(() => {
    if (told) notes.current?.focus();
  }, [told]);
  return (
    <Dialog open onOpenChange={(open) => !open && !approve.isPending && onClose()}>
      <DialogContent
        className="max-h-[92dvh] grid-cols-[minmax(0,1fr)] overflow-y-auto sm:max-w-2xl"
        finalFocus={() => (sent.current ? after.current : true)}
      >
        <DialogHeader>
          <DialogTitle className="pr-8">方針の案</DialogTitle>
          <DialogDescription>
            {shown.author} {formatTime(shown.updated_at)}
          </DialogDescription>
          <p>
            <IssueLink repository={repository} issue={{ issue: shown.issue, title }} />
          </p>
        </DialogHeader>
        {told && (
          <div ref={notes} tabIndex={-1} className="grid gap-2 outline-none">
            {note === null ? <ErrorNote error={approve.error} /> : <p role="status">{note}</p>}
          </div>
        )}
        {note !== GONE && <PolicyText text={shown.text} />}
        {admin && note !== GONE && (
          <div className="grid gap-3 border-t pt-4">
            <p>
              承認すると、この範囲の PR は、Approve
              を待たずにマージされるようになります（ほかの理由で待つ PR は、待ったままです）。
            </p>
            <p className="text-muted-foreground">
              今はまだ承認を記録するだけで、マージの条件は変わりません。承認は 30 日で切れます。
            </p>
            <Button
              className="h-10 sm:h-8 sm:w-fit"
              disabled={approve.isPending}
              onClick={() => {
                sent.current = true;
                approve.mutate();
              }}
            >
              {approve.isPending ? "承認しています…" : "この方針を承認する"}
            </Button>
          </div>
        )}
        {!admin && (
          <p className="text-muted-foreground">
            承認できるのは、このリポジトリを管理する人だけです。
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** 題は src/ingest/core/proposals.ts の TITLES と同じ */
const TITLES = /^#{1,6}[ \t]+(変えてよいこと|含まないこと|戻し方)[ \t]*$/mu;

/** 承認するのは原文なので、節の見出しだけを目立たせ、ほかは隠しコメントも含めてそのまま出す */
function PolicyText({ text }: Readonly<{ text: string }>) {
  // 題を囲んで分けるので、奇数番めが題になる
  const parts = text.split(TITLES).map((part) => part.trim());
  return (
    <div className="grid gap-2 wrap-anywhere whitespace-pre-wrap">
      {parts.map((part, at) =>
        at % 2 === 1 ? (
          <h4 key={at} className="font-medium not-first:pt-2">
            {part}
          </h4>
        ) : (
          part !== "" && <p key={at}>{part}</p>
        ),
      )}
    </div>
  );
}
