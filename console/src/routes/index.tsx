import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";

import { AccountOnly } from "@/components/account-only";
import { ErrorNote } from "@/components/error-note";
import { PortRow } from "@/components/port-row";
import { RegisterDialog } from "@/components/register-dialog";
import { RepositoryCard } from "@/components/repository-card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Card, CardContent, CardTitle } from "@/components/ui/card";

import { modesQuery, type Port, portsQuery } from "../lib/api.ts";

export const Route = createFileRoute("/")({
  component: () => <AccountOnly>{(account) => <Repositories account={account} />}</AccountOnly>,
});

/** 起動先は小文字で、台帳は書いたままの名前で持つ */
const portsOf = (ports: readonly Port[], repository: string): Port[] =>
  ports.filter((port) => port.repository.toLowerCase() === repository.toLowerCase());

/** 台帳から外れたリポジトリの起動先（消せるように、別に出す） */
const strayPorts = (ports: readonly Port[], repositories: readonly string[]): Port[] => {
  const known = new Set(repositories.map((name) => name.toLowerCase()));
  return ports.filter((port) => !known.has(port.repository.toLowerCase()));
};

function Repositories({ account }: { account: string }) {
  const ports = useQuery(portsQuery(account));
  const modes = useQuery(modesQuery(account));
  const [registering, setRegistering] = useState<string | null>(null);
  if (ports.isPending || modes.isPending) {
    return <p className="text-muted-foreground">読み込んでいます…</p>;
  }
  if (ports.data === undefined || modes.data === undefined) {
    return <ErrorNote error={ports.error ?? modes.error} />;
  }
  const { ready, registered, repositories, without } = ports.data;
  return (
    <>
      <Notices ready={ready} registered={registered} />
      {modes.data.repositories.map((repository) => (
        <RepositoryCard
          key={repository.repository}
          account={account}
          repository={repository}
          ports={portsOf(ports.data.ports, repository.repository)}
          without={without.includes(repository.repository)}
          canSwitch={modes.data.admin}
          onRegister={ready ? () => setRegistering(repository.repository) : null}
        />
      ))}
      {modes.data.repositories.length === 0 && <Notice>見ているリポジトリがありません。</Notice>}
      <StrayPorts account={account} ports={strayPorts(ports.data.ports, repositories)} />
      <p className="text-xs text-muted-foreground">
        動かし方を切り替えられるのは、管理する人だけです。反映まで 30 秒ほどかかります。
      </p>
      {registering !== null && (
        <RegisterDialog
          account={account}
          repository={registering}
          onClose={() => setRegistering(null)}
        />
      )}
    </>
  );
}

function Notices({ ready, registered }: { ready: boolean; registered: boolean }) {
  return (
    <>
      {!ready && (
        <Notice>
          本体の Worker が、まだ鍵を置いていません。置くまで、起動先は登録できません。
        </Notice>
      )}
      {!registered && (
        <Notice>
          あなたは、このアカウントに起動先を登録していません。本体の Worker
          の環境の値に起動先があれば、それで起動されます。
        </Notice>
      )}
    </>
  );
}

function Notice({ children }: { children: ReactNode }) {
  return (
    <Alert>
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

function StrayPorts({ account, ports }: { account: string; ports: readonly Port[] }) {
  if (ports.length === 0) return null;
  return (
    <Card className="gap-0 pb-0">
      <CardContent className="pb-4">
        <CardTitle>
          <h2>見ていないリポジトリの起動先</h2>
        </CardTitle>
      </CardContent>
      <ul>
        {ports.map((port) => (
          <PortRow
            key={`${port.repository} ${port.login} ${port.kind} ${port.slot}`}
            account={account}
            port={port}
          />
        ))}
      </ul>
    </Card>
  );
}
