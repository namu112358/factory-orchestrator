import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import * as v from "valibot";

import { AccountOnly } from "@/components/account-only";
import { QueryErrorNote } from "@/components/error-note";
import { PortRow } from "@/components/port-row";
import { RegisterDialog } from "@/components/register-dialog";
import { RepositoryDetail } from "@/components/repository-detail";
import { RepositoryList } from "@/components/repository-list";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Card, CardContent, CardTitle } from "@/components/ui/card";

import { type Modes, modesQuery, type Port, type Ports, portsQuery } from "../lib/api.ts";
import { viewsOf } from "../lib/repository-view.ts";

const searchSchema = v.object({ repository: v.optional(v.fallback(v.string(), "")) });

export const Route = createFileRoute("/")({
  validateSearch: searchSchema,
  component: () => <AccountOnly>{(account) => <Repositories account={account} />}</AccountOnly>,
});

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
      <Panes account={account} ports={ports.data} modes={modes.data} />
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

type PanesProps = { account: string; ports: Ports | undefined; modes: Modes | undefined };

/** 左の一覧と、右の 1 つの詳細。狭い画面では、選ぶまで一覧だけ、選んだら詳細だけを出す */
function Panes({ account, ports, modes }: Readonly<PanesProps>) {
  const { repository: asked } = Route.useSearch();
  const [registering, setRegistering] = useState(false);
  const views = viewsOf(ports, modes);
  if (views === undefined) return null;
  const chosen = views.find((view) => view.name === asked);
  const view = chosen ?? views[0];
  if (view === undefined) return <Notice>見ているリポジトリがありません。</Notice>;
  return (
    <div className="grid items-start gap-4 @3xl/main:grid-cols-[19rem_minmax(0,1fr)]">
      <RepositoryList
        views={views}
        shown={view.name}
        className={chosen === undefined ? "grid" : "hidden @3xl/main:grid"}
      />
      <RepositoryDetail
        key={view.name}
        account={account}
        view={view}
        canSwitch={modes?.admin === true}
        onRegister={ports?.ready === true ? () => setRegistering(true) : null}
        className={chosen === undefined ? "hidden @3xl/main:grid" : "grid"}
      />
      {registering && (
        <RegisterDialog
          account={account}
          repository={view.name}
          onClose={() => setRegistering(false)}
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
