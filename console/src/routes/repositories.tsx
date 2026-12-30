import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { AccountOnly } from "@/components/account-only";
import { AddRepository, NotInstalled } from "@/components/add-repository";
import { QueryErrorNote } from "@/components/error-note";
import { InstalledNote, RereadInstalled } from "@/components/installed-note";
import { PortRow } from "@/components/port-row";
import { RepositoryList } from "@/components/repository-list";
import { Card, CardContent, CardTitle } from "@/components/ui/card";

import { modesQuery, type Port, portsQuery } from "../lib/api.ts";
import { useRepository } from "../lib/use-repository.tsx";

export const Route = createFileRoute("/repositories")({
  component: () => <AccountOnly>{(account) => <Repositories account={account} />}</AccountOnly>,
});

/** 台帳から外れたリポジトリの起動用 API（消せるように、別に出す） */
const strayPorts = (ports: readonly Port[], repositories: readonly string[]): Port[] => {
  const known = new Set(repositories.map((name) => name.toLowerCase()));
  return ports.filter((port) => !known.has(port.repository.toLowerCase()));
};

/** 起動用 API と動かし方は別々に読む。片方が読めない・遅いときも、読めた分で並べる */
function Repositories({ account }: Readonly<{ account: string }>) {
  const ports = useQuery(portsQuery(account));
  const modes = useQuery(modesQuery(account));
  const { views } = useRepository();
  return (
    <>
      <div className="flex flex-wrap justify-end gap-2">
        <RereadInstalled account={account} />
        <AddRepository account={account} />
      </div>
      <NotInstalled />
      <QueryErrorNote error={modes.error} />
      <QueryErrorNote error={ports.error} />
      {(ports.isPending || modes.isPending) && (
        <p className="text-muted-foreground">読み込んでいます…</p>
      )}
      <InstalledNote names={modes.data?.unregistered ?? []} />
      {views !== undefined && <RepositoryList account={account} views={views} />}
      {ports.data !== undefined && (
        <StrayPorts
          account={account}
          ports={strayPorts(ports.data.ports, ports.data.repositories)}
        />
      )}
    </>
  );
}

function StrayPorts({ account, ports }: Readonly<{ account: string; ports: readonly Port[] }>) {
  if (ports.length === 0) return null;
  return (
    <Card className="gap-0 pb-0">
      <CardContent className="pb-4">
        <CardTitle>
          <h2>見ていないリポジトリの起動用 API</h2>
        </CardTitle>
      </CardContent>
      <ul>
        {ports.map((port) => (
          <PortRow
            key={`${port.repository} ${port.login} ${port.kind} ${port.slot}`}
            account={account}
            port={port}
            ports={ports}
          />
        ))}
      </ul>
    </Card>
  );
}
