import { PlusIcon, TriangleAlertIcon } from "lucide-react";

import { ModeSwitch } from "@/components/mode-switch";
import { PortRow } from "@/components/port-row";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardTitle } from "@/components/ui/card";

import type { Port, Repository } from "../lib/api.ts";
import { MODE_NOW } from "../lib/words.ts";

type Props = {
  account: string;
  repository: Repository;
  ports: readonly Port[];
  /** 自分の起動先が無いので、自分の Issue が起動されない */
  without: boolean;
  canSwitch: boolean;
  onRegister: (() => void) | null;
};

const portKey = (port: Port): string => `${port.login} ${port.kind} ${port.slot}`;

export function RepositoryCard({ account, repository, ports, ...props }: Props) {
  const showWarnings = repository.mode !== "live" && repository.warnings.length > 0;
  return (
    <Card className="gap-0 pb-0">
      <CardContent className="grid gap-3 pb-4">
        <div className="grid items-center gap-3 sm:flex sm:justify-between">
          <CardTitle className="min-w-0 wrap-anywhere">
            <h2>{repository.repository}</h2>
          </CardTitle>
          {!props.canSwitch && <p className="text-muted-foreground">{MODE_NOW[repository.mode]}</p>}
        </div>
        {props.canSwitch && <ModeSwitch account={account} repository={repository} />}
        {showWarnings && (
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
        {props.without && (
          <p className="text-muted-foreground">
            あなたの起動先がありません。ここでは、あなたの Issue は起動されず、人の番になります。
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
