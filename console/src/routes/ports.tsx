import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";

import { AccountOnly } from "@/components/account-only";
import { QueryErrorNote } from "@/components/error-note";
import { RegisterDialog } from "@/components/register-dialog";
import { RepositoryOnly } from "@/components/repository-only";
import { RepositoryPorts } from "@/components/repository-ports";
import { Alert, AlertDescription } from "@/components/ui/alert";

import { modesQuery, portsQuery } from "../lib/api.ts";

export const Route = createFileRoute("/ports")({
  component: () => <AccountOnly>{(account) => <PortsScreen account={account} />}</AccountOnly>,
});

function PortsScreen({ account }: Readonly<{ account: string }>) {
  const ports = useQuery(portsQuery(account));
  const modes = useQuery(modesQuery(account));
  // 開いたときの名前を持つ。入力の途中で「戻る」を押しても、登録先を替えない
  const [registering, setRegistering] = useState<string | null>(null);
  return (
    <>
      <RepositoryOnly>
        {(name, view) => (
          <>
            <QueryErrorNote error={modes.error} />
            <QueryErrorNote error={ports.error} />
            {ports.isPending && <p className="text-muted-foreground">読み込んでいます…</p>}
            {ports.data !== undefined && (
              <Notices ready={ports.data.ready} registered={ports.data.registered} />
            )}
            <RepositoryPorts
              account={account}
              view={view}
              onRegister={ports.data?.ready === true ? () => setRegistering(name) : null}
            />
          </>
        )}
      </RepositoryOnly>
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

function Notices({ ready, registered }: Readonly<{ ready: boolean; registered: boolean }>) {
  return (
    <>
      {!ready && (
        <Notice>
          本体の Worker が、まだ鍵を置いていません。置くまで、起動用 API は登録できません。
        </Notice>
      )}
      {!registered && (
        <Notice>
          あなたは、このアカウントに起動用 API を登録していません。本体の Worker の環境の値に起動用
          API があれば、それで起動されます。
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
