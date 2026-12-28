import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { ErrorNote } from "@/components/error-note";
import { Button } from "@/components/ui/button";

import { type Claude, type ClaudeKey, putClaudeKeyFirst, removeClaudeKey } from "../lib/api.ts";
import { formatShortTime, KEY_FAILURE_WORDS } from "../lib/words.ts";

export function ClaudeKeyList({
  account,
  claude: { admin, keys },
}: Readonly<{ account: string; claude: Claude }>) {
  if (keys.length === 0) return <p>まだ登録していません。</p>;
  return (
    <ol aria-label="Claude API のキーを使う順">
      {keys.map((key, index) => (
        <li key={key.id} className="py-4 not-first:border-t first:pt-0 last:pb-0">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <State
              stored={key}
              place={index === 0 ? "1 番め" : `フォールバック ${index}`}
              only={keys.length === 1}
            />
            {admin && (
              <Actions
                account={account}
                stored={key}
                first={index === 0}
                last={keys.length === 1}
              />
            )}
          </div>
        </li>
      ))}
    </ol>
  );
}

type StateProps = Readonly<{ stored: ClaudeKey; place: string; only: boolean }>;

function State({ stored: key, place, only }: StateProps) {
  return (
    <div className="min-w-0">
      <p className="font-medium">
        {place}　…{key.key_tail}
      </p>
      <p className="text-xs text-muted-foreground">
        登録 {formatShortTime(key.updated_at)}　{key.updated_by}
        {key.used_at !== null && `　最後に使えた ${formatShortTime(key.used_at)}`}
      </p>
      {!key.current && (
        <p className="text-warning-text">鍵が替わって使えないので、登録し直してください。</p>
      )}
      <Trouble stored={key} only={only} />
    </div>
  );
}

function Trouble({ stored: key, only }: Readonly<{ stored: ClaudeKey; only: boolean }>) {
  if (key.failure === null || key.failed_at === null) return null;
  const status = key.failed_status === null ? "" : `（${key.failed_status}）`;
  const rest = only ? null : key.rest_until;
  return (
    <p className="text-sm text-warning-text">
      {formatShortTime(key.failed_at)} に使えませんでした:{" "}
      {KEY_FAILURE_WORDS[key.failure] ?? key.failure}
      {status}
      {rest !== null &&
        rest > Date.now() &&
        `。${formatShortTime(rest)} まで、ほかのキーを先に使います`}
    </p>
  );
}

type ActionProps = Readonly<{ account: string; stored: ClaudeKey; first: boolean; last: boolean }>;

function Actions({ account, stored: { id, key_tail: tail }, first, last }: ActionProps) {
  const [asking, setAsking] = useState(false);
  const queryClient = useQueryClient();
  const reload = () => queryClient.invalidateQueries({ queryKey: ["account", account] });
  const promote = useMutation({
    mutationFn: () => putClaudeKeyFirst(account, id),
    onSuccess: reload,
  });
  const remove = useMutation({
    mutationFn: () => removeClaudeKey(account, id),
    onSuccess: reload,
    onSettled: () => setAsking(false),
  });
  return (
    <div className="flex flex-wrap gap-2">
      {!first && (
        <Button
          variant="outline"
          className="h-10 sm:h-8"
          aria-label={`…${tail} を 1 番めにする`}
          disabled={promote.isPending}
          onClick={() => promote.mutate()}
        >
          1 番めにする
        </Button>
      )}
      <Button
        variant="outline"
        className="h-10 sm:h-8"
        aria-label={`…${tail} を消す`}
        onClick={() => setAsking(true)}
      >
        消す
      </Button>
      <ErrorNote error={promote.error ?? remove.error} />
      {asking && (
        <ConfirmDialog
          title={`${account} の Claude API のキー …${tail} を消しますか？`}
          description={
            last ? "Issue のラベル付けが止まります。" : "残りのキーで、ラベル付けを続けます。"
          }
          action="消す"
          destructive
          pending={remove.isPending}
          onConfirm={() => remove.mutate()}
          onClose={() => setAsking(false)}
        />
      )}
    </div>
  );
}
