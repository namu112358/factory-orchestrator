import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { AccountOnly } from "@/components/account-only";
import { PerRepository } from "@/components/per-repository";
import { RepositoryOnly } from "@/components/repository-only";
import { StatusCard } from "@/components/status-card";

import { statusQuery } from "../lib/status-api.ts";

export const Route = createFileRoute("/status")({
  component: () => (
    <AccountOnly>
      {(account) => (
        <RepositoryOnly>
          {(repository) => <Status account={account} repository={repository} />}
        </RepositoryOnly>
      )}
    </AccountOnly>
  ),
});

function Status({ account, repository }: Readonly<{ account: string; repository: string }>) {
  return (
    <PerRepository query={useQuery(statusQuery(account))}>
      {({ repositories }) => (
        <>
          {repositories
            .filter((status) => status.repository === repository)
            .map((status) => (
              <StatusCard key={status.repository} account={account} status={status} />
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
