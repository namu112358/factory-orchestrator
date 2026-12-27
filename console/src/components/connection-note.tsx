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

/** 今の画面が使っていて、サーバーに届かなかった読み込みのうち、中身がいちばん古いもの */
const oldestUnreached = (cache: QueryCache) =>
  cache
    .getAll()
    .filter((query) => query.isActive() && isUnreachable(query.state.error))
    .map((query) => query.state)
    .toSorted((a, b) => a.dataUpdatedAt - b.dataUpdatedAt)[0];

function useUnreached() {
  const cache = useQueryClient().getQueryCache();
  return useSyncExternalStore(
    (changed) => cache.subscribe(notifyManager.batchCalls(changed)),
    () => oldestUnreached(cache),
    () => undefined,
  );
}

/** サーバーに届かないことを、画面に 1 つだけ出す（読み込みごとに出すと、同じ文が並ぶ） */
export function ConnectionNote() {
  const unreached = useUnreached();
  if (!unreached?.error) return null;
  const { error, dataUpdatedAt } = unreached;
  return (
    <Alert variant="destructive">
      <CircleAlertIcon />
      <AlertTitle>{error.message}</AlertTitle>
      <AlertDescription className="grid justify-items-start gap-2">
        {dataUpdatedAt > 0 && (
          <span>
            今の状態とは違うことがあります（{formatTime(dataUpdatedAt)} に読み込んだ内容です）。
          </span>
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
