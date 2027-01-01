import { TriangleAlertIcon } from "lucide-react";

import { LimitList } from "@/components/limit-list";
import { LocalCiChoice } from "@/components/local-ci-choice";
import { MergeModeChoice } from "@/components/merge-mode-choice";
import { ModeSwitch } from "@/components/mode-switch";
import { RepositoryHeading } from "@/components/repository-heading";
import { ToolList } from "@/components/tool-list";
import { TrunkFeatures } from "@/components/trunk-features";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Card, CardContent } from "@/components/ui/card";

import type { RepositoryView } from "../lib/repository-view.ts";

type Props = Readonly<{ account: string; view: RepositoryView }>;

export function RepositorySettings({ account, view }: Props) {
  const { name, repository } = view;
  return (
    <Card>
      <CardContent className="@container/detail grid gap-7">
        {repository?.admin === true ? (
          <ModeSwitch account={account} repository={repository} />
        ) : (
          <RepositoryHeading name={name} mode={repository?.mode} />
        )}
        {repository !== undefined && <ToolList tools={repository.tools} />}
        <MergeModeChoice account={account} repository={name} />
        <LocalCiChoice account={account} repository={name} mode={repository?.mode} />
        <TrunkFeatures account={account} repository={name} mode={repository?.mode} />
        <LimitList account={account} repository={name} />
        <Warnings view={view} />
      </CardContent>
    </Card>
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
