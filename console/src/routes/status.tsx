import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { AccountOnly } from "@/components/account-only";
import { ErrorNote } from "@/components/error-note";
import { StatusCard } from "@/components/status-card";

import { statusQuery } from "../lib/api.ts";

export const Route = createFileRoute("/status")({
  component: () => <AccountOnly>{(account) => <Status account={account} />}</AccountOnly>,
});

function Status({ account }: Readonly<{ account: string }>) {
  const { data, error } = useQuery(statusQuery(account));
  if (data === undefined) {
    return error === null ? (
      <p className="text-muted-foreground">読み込んでいます…</p>
    ) : (
      <ErrorNote error={error} />
    );
  }
  if (data.repositories.length === 0) {
    return <p className="text-muted-foreground">見ているリポジトリがありません。</p>;
  }
  return (
    <>
      <ErrorNote error={error} />
      {data.repositories.map((status) => (
        <StatusCard key={status.repository} status={status} />
      ))}
      <p className="text-xs text-muted-foreground">
        Issue の一覧とラベルは毎時読み直します。人待ち・作業中などの状態は、見直すたびに変わります。
      </p>
    </>
  );
}
