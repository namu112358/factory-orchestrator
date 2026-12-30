import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { AccountOnly } from "@/components/account-only";
import { AskRoutineCard } from "@/components/ask-routine-card";
import { ClaudeKeyCard } from "@/components/claude-key-card";
import { QueryErrorNote } from "@/components/error-note";
import { LabelInstructionsCard } from "@/components/label-instructions-card";
import { LabelOpinionsCard } from "@/components/label-opinions-card";
import { LabelRunsCard } from "@/components/label-runs-card";
import { LabelWriteCard } from "@/components/label-write-card";
import { RepositoryOnly } from "@/components/repository-only";

import { claudeQuery } from "../lib/api.ts";

export const Route = createFileRoute("/labels")({
  component: () => <AccountOnly>{(account) => <Labels account={account} />}</AccountOnly>,
});

/** 記録の綴りは、台帳の行と、大文字と小文字が違うことがある */
const isOf = (name: string) => (record: { repository: string }) =>
  record.repository.toLowerCase() === name.toLowerCase();

/** キーと切り替えは別々に読む。片方が読めないときも、もう片方は使えるようにする（止めるのを待たせない） */
function Labels({ account }: Readonly<{ account: string }>) {
  const { data, error } = useQuery(claudeQuery(account));
  return (
    <>
      {data === undefined ? (
        <QueryErrorNote error={error} />
      ) : (
        <ClaudeKeyCard account={account} claude={data} />
      )}
      <AskRoutineCard account={account} />
      <RepositoryOnly>
        {(repository) => (
          <>
            <LabelWriteCard account={account} repository={repository} />
            <LabelInstructionsCard account={account} repository={repository} />
            {data !== undefined && <LabelRunsCard runs={data.runs.filter(isOf(repository))} />}
            {data !== undefined && (
              <LabelOpinionsCard opinions={data.opinions.filter(isOf(repository))} />
            )}
          </>
        )}
      </RepositoryOnly>
    </>
  );
}
