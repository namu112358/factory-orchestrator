import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type RefObject, useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { ErrorNote } from "@/components/error-note";
import { IssueLink } from "@/components/issue-link";
import { PolicyText } from "@/components/policy-dialog";
import { Button } from "@/components/ui/button";

import { ApiError } from "../lib/api.ts";
import {
  type Approval,
  approvePolicy,
  policiesQuery,
  type RepositoryPolicies,
  revokePolicy,
  withoutApproval,
} from "../lib/policy-api.ts";
import { useSave } from "../lib/use-save.ts";
import { formatTime } from "../lib/words.ts";

const ENDED = "承認が取り消されたか、期限が切れたので、コメントは書きませんでした。";
const REPLACED =
  "Issue の案が替わったか消えたか、Issue が閉じたので、コメントは書けません。承認は有効なままです。";
const STILL =
  "コメントはまだ書けていません（GitHub の一時の失敗か、動かし方が「running」でないため）。承認は有効です。少し待ってから、もう一度押してください。";
const REVOKE =
  "この範囲の PR は、また Approve を待つようになります（反映まで最長で約 1 時間）。その間にマージされる PR と、もうマージされた PR は戻りません。";

type Props = Readonly<{
  account: string;
  policies: RepositoryPolicies;
  titleOf: (issue: number) => string | undefined;
  /** 押したボタンが消えたときに、代わりにフォーカスを戻す所。一覧が空でも、画面の同じ位置に残るもの */
  after: RefObject<HTMLElement | null>;
}>;

function useRewrite({ account, policies: { repository }, after }: Props) {
  const queryClient = useQueryClient();
  const query = policiesQuery(account);
  return useMutation({
    mutationFn: async ({ id, issue, text }: Approval) => {
      // 書き直しは承認と同じ要求なので、ほかの人が取り消した後に送ると、承認し直してしまう。先に読み直す
      const latest = await queryClient.fetchQuery({ ...query, staleTime: 0 });
      const found = latest.repositories.flatMap((r) => r.approvals).find((a) => a.id === id);
      if (found?.active !== true) throw new Error(ENDED);
      if (found.comment_id !== null) return;
      const { commented } = await approvePolicy(account, { repository, issue, text });
      if (!commented) throw new Error(STILL);
    },
    onSettled: () => {
      after.current?.focus();
      return queryClient.invalidateQueries({ queryKey: query.queryKey });
    },
  });
}

function useRevoke({ account, after }: Props) {
  const queryClient = useQueryClient();
  const { queryKey } = policiesQuery(account);
  const [asking, setAsking] = useState<Approval | null>(null);
  const revoke = useSave({
    queryKey,
    save: ({ id }: Approval) => revokePolicy(account, id),
    apply: withoutApproval,
    onDone: () => setAsking(null),
  });
  const returnFocus = () => {
    const all = queryClient.getQueryData(queryKey)?.repositories ?? [];
    const listed = all.some((r) => r.approvals.some((a) => a.id === asking?.id));
    // 要素を渡すと、その中の初めのリンク（これから消える行）に移り、行と一緒にフォーカスが無くなる
    if (!listed) after.current?.focus();
    return listed;
  };
  return { asking, setAsking, revoke, returnFocus };
}

type Tried = Readonly<{ error: Error | null; variables: Approval | undefined }>;

/** 知らせには「承認は有効」と書いてあるので、承認が一覧から消えた後は、消えたことの知らせだけを残す */
function wordsOf({ error, variables }: Tried, listed: readonly Approval[]): string | null {
  if (error === null) return null;
  if (error.message !== ENDED && listed.every((a) => a.id !== variables?.id)) return null;
  return error instanceof ApiError && error.status === 409 ? REPLACED : error.message;
}

const noteOf = (words: string | null | undefined, on: Approval | undefined): Error | null =>
  words == null ? null : new Error(`#${on?.issue}: ${words}`);

export function ApprovedPolicies(props: Props) {
  const { policies, titleOf } = props;
  const { repository, admin, proposals } = policies;
  const { asking, setAsking, revoke, returnFocus } = useRevoke(props);
  const rewrite = useRewrite(props);
  const approvals = policies.approvals.filter((a) => a.active);
  const error =
    noteOf(revoke.error?.message, revoke.variables) ??
    noteOf(wordsOf(rewrite, approvals), rewrite.variables);
  if (approvals.length === 0 && error === null) return null;
  return (
    <section className="grid gap-1 border-t px-(--card-spacing) py-4" aria-label="承認した方針">
      <h3 className="font-medium">
        承認した方針{" "}
        <span className="font-normal text-muted-foreground tabular-nums">
          {approvals.length} 件
        </span>
      </h3>
      <ul>
        {approvals.map((approval) => (
          <li key={approval.id} className="grid gap-2 py-3 not-first:border-t last:pb-0">
            <IssueLink
              repository={repository}
              issue={{ issue: approval.issue, title: titleOf(approval.issue) }}
            />
            <Details approval={approval} />
            {admin && (
              <Actions
                approval={approval}
                // 新しい案が待っている間は、前の文では承認し直せず、書き直しも断られる
                rewritable={proposals.every((p) => p.issue !== approval.issue)}
                disabled={revoke.isPending || rewrite.isPending}
                onRewrite={() => {
                  revoke.reset();
                  rewrite.mutate(approval);
                }}
                onRevoke={() => setAsking(approval)}
              />
            )}
          </li>
        ))}
      </ul>
      <ErrorNote error={error} />
      {asking !== null && (
        <ConfirmDialog
          title={`#${asking.issue} の方針の承認を取り消しますか？`}
          description={REVOKE}
          action="取り消す"
          destructive
          pending={revoke.isPending}
          finalFocus={returnFocus}
          onConfirm={() => {
            rewrite.reset();
            revoke.mutate(asking);
          }}
          onClose={() => setAsking(null)}
        />
      )}
    </section>
  );
}

type ActionsProps = Readonly<{
  approval: Approval;
  rewritable: boolean;
  disabled: boolean;
  onRewrite: () => void;
  onRevoke: () => void;
}>;

function Actions({ approval, rewritable, disabled, onRewrite, onRevoke }: ActionsProps) {
  const look = { variant: "outline", className: "h-10 sm:h-8", disabled } as const;
  return (
    <div className="flex flex-wrap gap-2">
      {approval.comment_id === null && rewritable && (
        <Button {...look} onClick={onRewrite}>
          #{approval.issue} のコメントを書き直す
        </Button>
      )}
      <Button {...look} onClick={onRevoke}>
        #{approval.issue} の承認を取り消す
      </Button>
    </div>
  );
}

function Details({ approval }: Readonly<{ approval: Approval }>) {
  return (
    <>
      <p className="text-xs text-muted-foreground tabular-nums wrap-anywhere">
        期限 {formatTime(approval.expires_at)}　承認 {approval.approved_by}{" "}
        {formatTime(approval.approved_at)}
      </p>
      {approval.comment_id === null && (
        <p className="text-warning-text">Issue へのコメントは、まだ書けていません。</p>
      )}
      <details>
        <summary className="w-fit cursor-pointer pb-2">承認した範囲</summary>
        <PolicyText text={approval.text} />
      </details>
    </>
  );
}
