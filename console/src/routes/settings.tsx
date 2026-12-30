import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { AccountOnly } from "@/components/account-only";
import { QueryErrorNote } from "@/components/error-note";
import { RepositoryOnly } from "@/components/repository-only";
import { RepositorySettings } from "@/components/repository-settings";

import { modesQuery } from "../lib/api.ts";

export const Route = createFileRoute("/settings")({
  component: () => <AccountOnly>{(account) => <Settings account={account} />}</AccountOnly>,
});

/** 起動用 API の読み込みを待たない。読めない・遅いときも、止められるようにする */
function Settings({ account }: Readonly<{ account: string }>) {
  const { error, isPending } = useQuery(modesQuery(account));
  return (
    <RepositoryOnly>
      {(_, view) => (
        <>
          <QueryErrorNote error={error} />
          {isPending && <p className="text-muted-foreground">読み込んでいます…</p>}
          <RepositorySettings account={account} view={view} />
          <p className="text-xs text-muted-foreground">
            動かし方を切り替えられるのは、GitHub でそのリポジトリの Admin
            の権限を持つ人だけです。反映まで 30 秒ほどかかります。
          </p>
        </>
      )}
    </RepositoryOnly>
  );
}
