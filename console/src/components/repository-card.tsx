import { PlusIcon, TriangleAlertIcon } from "lucide-react";

import { ModeSwitch } from "@/components/mode-switch";
import { PortRow } from "@/components/port-row";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardTitle } from "@/components/ui/card";

import type { Mode, Port, Repository } from "../lib/api.ts";
import { MODE_LOOK } from "../lib/mode.ts";
import { MODE_NOW } from "../lib/words.ts";

type Props = {
  account: string;
  name: string;
  /** 動かし方。まだ読めていなければ undefined */
  repository: Repository | undefined;
  ports: readonly Port[];
  /** 自分の起動先が無いので、自分の Issue が起動されない */
  without: boolean;
  canSwitch: boolean;
  onRegister: (() => void) | null;
};

const portKey = (port: Port): string => `${port.login} ${port.kind} ${port.slot}`;

export function RepositoryCard({ account, name, repository, ports, ...props }: Readonly<Props>) {
  const [owner, ...rest] = name.split("/");
  return (
    <Card className="gap-0 pb-0">
      <CardContent className="grid gap-3 pb-4">
        <div className="flex items-start justify-between gap-3">
          <CardTitle className="min-w-0 wrap-anywhere">
            <h2>
              <span className="font-normal text-muted-foreground">{owner}/</span>
              {rest.join("/")}
            </h2>
          </CardTitle>
          {repository !== undefined && <ModeBadge mode={repository.mode} />}
        </div>
        {repository !== undefined && (
          <ModeSection account={account} repository={repository} canSwitch={props.canSwitch} />
        )}
        {props.without && (
          <p className="text-muted-foreground">
            あなたの起動先がありません。1
            つでも登録した人は、環境の値の起動先を使わないので、ここでは、あなたの Issue
            は起動されず、人の番になります。
          </p>
        )}
      </CardContent>
      {ports.length > 0 && (
        <ul>
          {ports.map((port) => (
            <PortRow key={portKey(port)} account={account} port={port} />
          ))}
        </ul>
      )}
      {props.onRegister !== null && (
        <div className="border-t p-2">
          <Button variant="ghost" className="h-10 sm:h-8" onClick={props.onRegister}>
            <PlusIcon />
            起動先を登録
          </Button>
        </div>
      )}
    </Card>
  );
}

function ModeBadge({ mode }: Readonly<{ mode: Mode }>) {
  const { Icon, tone } = MODE_LOOK[mode];
  return (
    <Badge variant={tone}>
      <Icon />
      {MODE_NOW[mode]}
    </Badge>
  );
}

type ModeProps = { account: string; repository: Repository; canSwitch: boolean };

function ModeSection({ account, repository, canSwitch }: Readonly<ModeProps>) {
  return (
    <>
      {canSwitch && <ModeSwitch account={account} repository={repository} />}
      <p className="text-xs text-muted-foreground">登録した起動先（全員）: {repository.ports} 件</p>
      {repository.mode !== "live" && repository.warnings.length > 0 && (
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
      )}
    </>
  );
}
