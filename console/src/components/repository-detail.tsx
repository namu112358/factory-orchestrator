import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { ChevronLeftIcon, PlusIcon, TriangleAlertIcon } from "lucide-react";

import { AccountRests } from "@/components/account-rests";
import { LimitList } from "@/components/limit-list";
import { MergeModeChoice } from "@/components/merge-mode-choice";
import { ModeSwitch } from "@/components/mode-switch";
import { PersonPorts } from "@/components/person-ports";
import { PortOrder } from "@/components/port-order";
import { RepositoryHeading } from "@/components/repository-heading";
import { ToolList } from "@/components/tool-list";
import { TrunkFeatures } from "@/components/trunk-features";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";

import { byLogin } from "../lib/port-order.ts";
import type { RepositoryView } from "../lib/repository-view.ts";

type Props = {
  account: string;
  view: RepositoryView;
  canSwitch: boolean;
  onRegister: (() => void) | null;
  className: string;
};

export function RepositoryDetail({ account, view, className, ...props }: Readonly<Props>) {
  const { name, repository, without } = view;
  const canSwitch = props.canSwitch && repository !== undefined;
  return (
    <div className={cn("content-start gap-2", className)}>
      <Link
        to="/"
        search={({ account: chosen }) => ({ account: chosen })}
        className="flex h-10 w-fit items-center gap-1 text-sm text-info @3xl/main:hidden"
      >
        <ChevronLeftIcon className="size-4" />
        一覧に戻る
      </Link>
      <Card>
        <CardContent className="@container/detail grid gap-7">
          {canSwitch ? (
            <ModeSwitch account={account} repository={repository} />
          ) : (
            <RepositoryHeading name={name} mode={repository?.mode} />
          )}
          {without && <WithoutPort />}
          <PortList account={account} view={view} onRegister={props.onRegister} />
          {repository !== undefined && <ToolList tools={repository.tools} />}
          <MergeModeChoice account={account} repository={name} />
          <TrunkFeatures account={account} repository={name} mode={repository?.mode} />
          <LimitList account={account} repository={name} />
          <Warnings view={view} />
        </CardContent>
      </Card>
    </div>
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

type PortListProps = Pick<Props, "account" | "view" | "onRegister">;

function PortList({ account, view, onRegister }: Readonly<PortListProps>) {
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

function Warnings({ view: { repository } }: Readonly<{ view: RepositoryView }>) {
  if (repository === undefined || repository.mode === "live") return null;
  if (repository.warnings.length === 0) return null;
  return (
    <Alert>
      <TriangleAlertIcon />
      <AlertTitle>動かす前に確かめること</AlertTitle>
      <AlertDescription>
        <ul className="grid gap-1 wrap-anywhere">
          {repository.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  );
}
