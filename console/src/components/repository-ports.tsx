import { useQuery } from "@tanstack/react-query";
import { PlusIcon } from "lucide-react";

import { AccountRests } from "@/components/account-rests";
import { QueryErrorNote } from "@/components/error-note";
import { OwnPortOrder } from "@/components/own-port-order";
import { PersonPorts } from "@/components/person-ports";
import { PortOrder } from "@/components/port-order";
import { PortOrderChoice } from "@/components/port-order-choice";
import { RepositoryHeading } from "@/components/repository-heading";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";

import type { Port } from "../lib/api.ts";
import { ownPortOrdersQuery, portOrdersQuery } from "../lib/port-order-api.ts";
import { byLogin, portUseOf } from "../lib/port-order.ts";
import { type RepositoryView, rowOf } from "../lib/repository-view.ts";

type Props = Readonly<{
  account: string;
  view: RepositoryView;
  /** 登録できない間は null */
  onRegister: (() => void) | null;
}>;

export function RepositoryPorts(props: Props) {
  const { name, repository, without } = props.view;
  return (
    <Card>
      <CardContent className="grid gap-7">
        <RepositoryHeading name={name} mode={repository?.mode} />
        {without && <WithoutPort />}
        <PortList {...props} />
      </CardContent>
    </Card>
  );
}

function WithoutPort() {
  return (
    <p className="text-sm text-muted-foreground">
      あなたの起動用 API がありません。1 つでも登録した人は、環境の値の起動用 API
      を使わないので、ここでは、あなたの Issue は起動されず、人の番になります。
    </p>
  );
}

function PortList({ account, view, onRegister }: Props) {
  const { name, repository, ports, me } = view;
  const mine = { account, repository: name, live: repository?.mode === "live" };
  return (
    <section className="grid gap-2" aria-label="起動用 API">
      <div className="flex min-h-8 items-center justify-between gap-3">
        <h3 className="text-sm font-medium">
          起動用 API
          {repository !== undefined && (
            <span className="ml-2 text-xs font-normal text-muted-foreground">
              全員で {repository.ports} 件
            </span>
          )}
        </h3>
        {onRegister !== null && (
          <Button variant="outline" className="h-10 w-fit sm:h-8" onClick={onRegister}>
            <PlusIcon />
            起動用 API を登録
          </Button>
        )}
      </div>
      {/* 環境の値の起動用 API で動く人には、自分のまとまりが無い */}
      {!ports.some((port) => port.login === me) && <AccountRests {...mine} />}
      {ports.length > 0 && (
        <ul className="rounded-lg border [--card-spacing:--spacing(4)] *:first:border-t-0">
          {byLogin(ports).map(({ login, own }) => (
            <PersonPorts
              key={login}
              account={account}
              login={login}
              own={own}
              renamable={login === me}
            >
              {login === me && <AccountRests {...mine} className="px-(--card-spacing) pt-3" />}
            </PersonPorts>
          ))}
        </ul>
      )}
      <PortUsage account={account} name={name} ports={ports} me={me} />
    </section>
  );
}

type UsageProps = Readonly<{
  account: string;
  name: string;
  ports: readonly Port[];
  me: string | undefined;
}>;

function PortUsage({ account, name, ports, me }: UsageProps) {
  const orders = useQuery(portOrdersQuery(account));
  const own = useQuery(ownPortOrdersQuery(account));
  // 読める前に順を出すと、違う使い方の順が一瞬見える
  if (orders.isPending || own.isPending) return null;
  // 台帳に行の無いリポジトリには、変える先が無い
  const row = rowOf(orders.data, name);
  const choices = rowOf(own.data, name)?.choices;
  const mine = me === undefined || choices === undefined ? null : { me, choices };
  return (
    <>
      <QueryErrorNote error={orders.error} />
      <QueryErrorNote error={own.error} />
      {row !== undefined && (
        <PortOrderChoice account={account} row={row}>
          {mine !== null && <OwnPortOrder account={account} row={row} {...mine} />}
        </PortOrderChoice>
      )}
      <PortOrder ports={ports} orderOf={(login) => portUseOf(login, choices, row?.order ?? null)} />
    </>
  );
}
