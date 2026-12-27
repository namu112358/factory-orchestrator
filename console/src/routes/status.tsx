import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { AccountOnly } from "@/components/account-only";
import { PerRepository } from "@/components/per-repository";
import { StatusCard } from "@/components/status-card";

import { statusQuery } from "../lib/api.ts";

export const Route = createFileRoute("/status")({
  component: () => <AccountOnly>{(account) => <Status account={account} />}</AccountOnly>,
});

function Status({ account }: Readonly<{ account: string }>) {
  return (
    <PerRepository query={useQuery(statusQuery(account))}>
      {({ repositories }) => (
        <>
          {repositories.map((status) => (
            <StatusCard key={status.repository} status={status} />
          ))}
          <p className="text-xs text-muted-foreground">
            Issue
            の一覧とラベルは毎時読み直します。人待ち・作業中などの状態は、見直すたびに変わります。
          </p>
        </>
      )}
    </PerRepository>
  );
}
