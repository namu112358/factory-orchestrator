import { PlusIcon } from "lucide-react";

import { AccountRests } from "@/components/account-rests";
import { PersonPorts } from "@/components/person-ports";
import { PortOrder } from "@/components/port-order";
import { RepositoryHeading } from "@/components/repository-heading";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";

import { byLogin } from "../lib/port-order.ts";
import type { RepositoryView } from "../lib/repository-view.ts";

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
      <PortOrder ports={ports} />
    </section>
  );
}
