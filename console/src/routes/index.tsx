import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";

import { AccountOnly } from "@/components/account-only";
import { QueryErrorNote } from "@/components/error-note";
import { PortRow } from "@/components/port-row";
import { RegisterDialog } from "@/components/register-dialog";
import { RepositoryCard } from "@/components/repository-card";
import { SummaryCards } from "@/components/summary-cards";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Card, CardContent, CardTitle } from "@/components/ui/card";

import { type Modes, modesQuery, type Port, type Ports, portsQuery } from "../lib/api.ts";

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

/** 起動先と動かし方は別々に読む。片方が読めない・遅いときも、もう片方は使えるようにする（止めるのを待たせない） */
function Repositories({ account }: Readonly<{ account: string }>) {
  const ports = useQuery(portsQuery(account));
  const modes = useQuery(modesQuery(account));
  return (
    <>
      <QueryErrorNote error={modes.error} />
      <QueryErrorNote error={ports.error} />
      {(ports.isPending || modes.isPending) && (
        <p className="text-muted-foreground">読み込んでいます…</p>
      )}
      {ports.data !== undefined && (
        <Notices ready={ports.data.ready} registered={ports.data.registered} />
      )}
      <SummaryCards ports={ports.data} modes={modes.data} />
      <Cards account={account} ports={ports.data} modes={modes.data} />
      {ports.data !== undefined && (
        <StrayPorts
          account={account}
          ports={strayPorts(ports.data.ports, ports.data.repositories)}
        />
      )}
      <p className="text-xs text-muted-foreground">
        動かし方を切り替えられるのは、管理する人だけです。反映まで 30 秒ほどかかります。
      </p>
    </>
  );
}

type CardsProps = { account: string; ports: Ports | undefined; modes: Modes | undefined };

function Cards({ account, ports, modes }: Readonly<CardsProps>) {
  const [registering, setRegistering] = useState<string | null>(null);
  const names = modes?.repositories.map((r) => r.repository) ?? ports?.repositories;
  if (names?.length === 0) return <Notice>見ているリポジトリがありません。</Notice>;
  return (
    <div className="*:mb-4 *:break-inside-avoid empty:hidden gap-4 @3xl/main:columns-2">
      {names?.map((name) => (
        <RepositoryCard
          key={name}
          account={account}
          name={name}
          repository={modes?.repositories.find((r) => r.repository === name)}
          ports={portsOf(ports?.ports ?? [], name)}
          without={ports?.without.includes(name) === true}
          canSwitch={modes?.admin === true}
          onRegister={ports?.ready === true ? () => setRegistering(name) : null}
        />
      ))}
      {registering !== null && (
        <RegisterDialog
          account={account}
          repository={registering}
          onClose={() => setRegistering(null)}
        />
      )}
    </div>
  );
}

function Notices({ ready, registered }: Readonly<{ ready: boolean; registered: boolean }>) {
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

function Notice({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <Alert>
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

function StrayPorts({ account, ports }: Readonly<{ account: string; ports: readonly Port[] }>) {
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
