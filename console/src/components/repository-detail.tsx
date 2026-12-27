import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { ChevronLeftIcon, PlusIcon, TriangleAlertIcon } from "lucide-react";

import { LimitList } from "@/components/limit-list";
import { ModeSwitch } from "@/components/mode-switch";
import { PortOrder } from "@/components/port-order";
import { PortRow } from "@/components/port-row";
import { RepositoryHeading } from "@/components/repository-heading";
import { ToolList } from "@/components/tool-list";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";

import type { Port } from "../lib/api.ts";
import type { RepositoryView } from "../lib/repository-view.ts";

type Props = {
  account: string;
  view: RepositoryView;
  canSwitch: boolean;
  onRegister: (() => void) | null;
  className: string;
};

const portKey = (port: Port): string => `${port.login} ${port.kind} ${port.slot}`;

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
        <CardContent className="@container/detail grid gap-5">
          <RepositoryHeading name={name} mode={canSwitch ? undefined : repository?.mode} />
          {canSwitch && <ModeSwitch account={account} repository={repository} />}
          {without && <WithoutPort />}
          <div className="grid gap-5 @2xl/detail:grid-cols-2">
            {repository !== undefined && <ToolList tools={repository.tools} />}
            <PortList account={account} view={view} onRegister={props.onRegister} />
          </div>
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
  const { repository, ports } = view;
  return (
    <section className="grid content-start gap-1.5" aria-label="起動用 API">
      <h3 className="text-xs text-muted-foreground">
        起動用 API{repository !== undefined && `（全員で ${repository.ports} 件）`}
      </h3>
      <PortOrder ports={ports} />
      {ports.length > 0 && (
        <ul className="rounded-lg border [--card-spacing:--spacing(4)] *:first:border-t-0">
          {ports.map((port) => (
            <PortRow key={portKey(port)} account={account} port={port} />
          ))}
        </ul>
      )}
      {onRegister !== null && (
        <Button variant="outline" className="h-10 w-fit sm:h-8" onClick={onRegister}>
          <PlusIcon />
          起動用 API を登録
        </Button>
      )}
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
