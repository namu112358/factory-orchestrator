import {
  notifyManager,
  type QueryCache,
  useIsFetching,
  useQueryClient,
} from "@tanstack/react-query";
import { CircleAlertIcon } from "lucide-react";
import { useSyncExternalStore } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";

import { AccessExpired, isUnreachable } from "../lib/api.ts";
import { formatTime } from "../lib/words.ts";

/** 今の画面が使っていて、サーバーに届かなかった読み込み */
const unreached = (cache: QueryCache) =>
  cache.getAll().filter((query) => query.isActive() && isUnreachable(query.state.error));

/** 期限切れは、読み込み直しても直らないので先に出す */
const problem = (cache: QueryCache): Error | null | undefined => {
  const errors = unreached(cache).map((query) => query.state.error);
  return errors.find((error) => error instanceof AccessExpired) ?? errors[0];
};

/** いちばん古い中身の時刻。一度も読めていない読み込みは、見せている中身が無いので数えない */
const oldestRead = (cache: QueryCache): number | undefined =>
  unreached(cache)
    .map((query) => query.state.dataUpdatedAt)
    .filter((at) => at > 0)
    .toSorted((a, b) => a - b)[0];

function useCache<T>(read: (cache: QueryCache) => T): T | undefined {
  const cache = useQueryClient().getQueryCache();
  return useSyncExternalStore(
    (changed) => cache.subscribe(notifyManager.batchCalls(changed)),
    () => read(cache),
    () => undefined,
  );
}

/** サーバーに届かないことを、画面に 1 つだけ出す（読み込みごとに出すと、同じ文が並ぶ） */
export function ConnectionNote() {
  const error = useCache(problem);
  const readAt = useCache(oldestRead);
  if (!error) return null;
  return (
    <Alert variant="destructive">
      <CircleAlertIcon />
      <AlertTitle>{error.message}</AlertTitle>
      <AlertDescription className="grid justify-items-start gap-2">
        {readAt !== undefined && (
          <span>今の状態とは違うことがあります（{formatTime(readAt)} に読み込んだ内容です）。</span>
        )}
        {error instanceof AccessExpired ? <Reopen /> : <Retry />}
      </AlertDescription>
    </Alert>
  );
}

/** Access のログインの画面へは、ページごと開き直さないと移れない。書きかけの入力が消えるので、自動では開き直さない */
function Reopen() {
  return (
    <Button variant="outline" className="text-foreground" onClick={() => window.location.reload()}>
      ログインし直す
    </Button>
  );
}

function Retry() {
  const queries = useQueryClient();
  const reading = useIsFetching() > 0;
  return (
    <Button
      variant="outline"
      className="text-foreground"
      disabled={reading}
      onClick={() => void queries.refetchQueries({ type: "active" })}
    >
      {reading ? "読み込んでいます…" : "もう一度読み込む"}
    </Button>
  );
}
