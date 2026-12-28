import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { QueryErrorNote } from "@/components/error-note";
import { InstructionsDialog } from "@/components/instructions-dialog";
import { RepositoryHeading } from "@/components/repository-heading";
import { SettingsCard } from "@/components/settings-card";
import { Button } from "@/components/ui/button";

import guide from "../../../docs/jobs/assess.md?raw";
import { type InstructionsVersion, labelInstructionsQuery } from "../lib/api.ts";
import { formatShortTime } from "../lib/words.ts";

export function LabelInstructionsCard({ account }: Readonly<{ account: string }>) {
  const { data, error } = useQuery(labelInstructionsQuery(account));
  if (data === undefined) return <QueryErrorNote error={error} />;
  return (
    <SettingsCard
      title="ラベル付けの指示"
      description="共通の基準に、リポジトリごとの指示を足せます。"
      more="食い違うときは、足した指示に従います。リファインメントと実装の回が見立てるときにも使います。直せるのは、GitHub でそのリポジトリの Admin の権限を持つ人だけです。"
      error={error}
    >
      <details className="pb-4">
        <summary className="w-fit cursor-pointer">共通の基準を見る</summary>
        <pre className="mt-2 max-h-96 overflow-y-auto rounded-lg bg-muted p-3 font-sans whitespace-pre-wrap wrap-anywhere">
          {guide}
        </pre>
      </details>
      <ul>
        {data.repositories.map(({ repository, admin, versions }) => (
          <li key={repository} className="grid gap-2 border-t py-4 last:pb-0">
            <Repository
              account={account}
              repository={repository}
              versions={versions}
              canEdit={admin}
            />
          </li>
        ))}
      </ul>
    </SettingsCard>
  );
}

type RowProps = Readonly<{
  account: string;
  repository: string;
  versions: readonly InstructionsVersion[];
  canEdit: boolean;
}>;

function Repository({ account, repository, versions, canEdit }: RowProps) {
  const [editing, setEditing] = useState(false);
  const [current] = versions;
  return (
    <>
      <div className="flex items-center justify-between gap-3">
        <RepositoryHeading name={repository} mode={undefined} nested />
        {canEdit && (
          <Button
            variant="outline"
            className="h-10 sm:h-8"
            aria-label={`${repository} の指示を直す`}
            onClick={() => setEditing(true)}
          >
            指示を直す
          </Button>
        )}
      </div>
      <Current version={current} />
      {editing && (
        <InstructionsDialog
          account={account}
          repository={repository}
          versions={versions}
          onClose={() => setEditing(false)}
        />
      )}
    </>
  );
}

function Current({ version }: Readonly<{ version: InstructionsVersion | undefined }>) {
  return (
    <>
      {version === undefined || version.instructions === "" ? (
        <p className="text-muted-foreground">足した指示はありません。共通の基準だけで付けます。</p>
      ) : (
        <p className="max-h-60 overflow-y-auto whitespace-pre-wrap wrap-anywhere">
          {version.instructions}
        </p>
      )}
      {version !== undefined && (
        <p className="text-xs text-muted-foreground">
          {formatShortTime(version.changed_at)}　{version.changed_by}
        </p>
      )}
    </>
  );
}
