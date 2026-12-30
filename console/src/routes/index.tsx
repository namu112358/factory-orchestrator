import { useQuery } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import * as v from "valibot";

import { AccountOnly } from "@/components/account-only";
import { ActivityCard } from "@/components/activity-card";
import { QueryErrorNote } from "@/components/error-note";
import { HomeSummary } from "@/components/home-summary";
import { PersonCard } from "@/components/person-card";
import { RecentCard } from "@/components/recent-card";
import { RepositoryOnly } from "@/components/repository-only";
import { SlotsCard } from "@/components/slots-card";
import { WaitingCard } from "@/components/waiting-card";

import { limitsQuery, meQuery, ownLimitsQuery } from "../lib/api.ts";
import { slotsOf } from "../lib/slots.ts";
import { type RepositoryStatus, statusQuery } from "../lib/status-api.ts";

/** 画面を分ける前の、一覧の URL（`/?list=true`）。手順とブックマークを切らないために残す */
const searchSchema = v.object({ list: v.optional(v.fallback(v.boolean(), false)) });

export const Route = createFileRoute("/")({
  validateSearch: searchSchema,
  beforeLoad: ({ search: { list, account, repository } }) => {
    if (list !== true) return;
    throw redirect({ to: "/repositories", search: { account, repository }, replace: true });
  },
  component: () => (
    <AccountOnly>
      {(account) => (
        <RepositoryOnly>
          {(repository) => <Home account={account} repository={repository} />}
        </RepositoryOnly>
      )}
    </AccountOnly>
  ),
});

/** 今の状況・成績・最近の動きは別々に読む。どれかが読めなくても、ほかは出す */
function Home({ account, repository }: Readonly<{ account: string; repository: string }>) {
  const { data, error, isPending } = useQuery(statusQuery(account));
  const status = data?.repositories.find((r) => r.repository === repository);
  return (
    <>
      <QueryErrorNote error={error} />
      {isPending && <p className="text-muted-foreground">読み込んでいます…</p>}
      {data !== undefined && status === undefined && (
        <p className="text-muted-foreground">このリポジトリの状況は、まだ読み取っていません。</p>
      )}
      {status !== undefined && <Now account={account} status={status} />}
      <ActivityCard account={account} repository={repository} />
      {status !== undefined && (
        <>
          <WaitingCard status={status} />
          <PersonCard status={status} />
        </>
      )}
      <RecentCard account={account} repository={repository} />
    </>
  );
}

function Now({ account, status }: Readonly<{ account: string; status: RepositoryStatus }>) {
  const me = useQuery(meQuery).data?.login ?? "";
  const limits = useQuery(limitsQuery(account));
  const own = useQuery(ownLimitsQuery(account));
  const reading = limits.isPending || own.isPending;
  const slots = reading ? undefined : slotsOf({ status, me, limits: limits.data, own: own.data });
  return (
    <>
      <HomeSummary account={account} me={me} status={status} slots={slots} />
      <SlotsCard me={me} status={status} slots={slots} error={limits.error ?? own.error} />
    </>
  );
}
