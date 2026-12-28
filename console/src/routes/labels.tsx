import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";

import { AccountOnly } from "@/components/account-only";
import { ClaudeKeyCard } from "@/components/claude-key-card";
import { QueryErrorNote } from "@/components/error-note";
import { LabelBadges } from "@/components/label-badges";
import { LabelInstructionsCard } from "@/components/label-instructions-card";
import { LabelOpinionsCard } from "@/components/label-opinions-card";
import { LabelWriteCard } from "@/components/label-write-card";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";

import { claudeQuery, type LabelRun } from "../lib/api.ts";
import { formatTime, LABEL_RESULT_WORDS } from "../lib/words.ts";

export const Route = createFileRoute("/labels")({
  component: () => <AccountOnly>{(account) => <Labels account={account} />}</AccountOnly>,
});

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
      <LabelWriteCard account={account} />
      <LabelInstructionsCard account={account} />
      {data !== undefined && <Runs runs={data.runs} />}
      {data !== undefined && <LabelOpinionsCard opinions={data.opinions} />}
    </>
  );
}

function Runs({ runs }: Readonly<{ runs: readonly LabelRun[] }>) {
  if (runs.length === 0) return <p className="text-muted-foreground">まだ選んでいません。</p>;
  return (
    <Card className="gap-0 py-0">
      <ul aria-label="最近のラベル付け">
        {runs.map((run) => (
          <Run key={`${run.repository}#${run.issue}`} run={run} />
        ))}
      </ul>
    </Card>
  );
}

function Run({ run }: Readonly<{ run: LabelRun }>) {
  // 人が付けていた種類には付けないので、付けた回では、選んだものでなく付けたものを出す
  const labels = run.result === "written" ? run.added : run.labels;
  const word = LABEL_RESULT_WORDS[run.result] ?? run.result;
  const keyTail = run.key_tail === null ? "" : `（キー …${run.key_tail}）`;
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 not-first:border-t">
      <div className="min-w-0">
        <p className="font-medium wrap-anywhere">
          {run.repository}#{run.issue}
        </p>
        <p className="text-xs text-muted-foreground wrap-anywhere">
          {formatTime(run.updated_at)}
          {run.model !== null &&
            `　${run.model}${keyTail}　入力 ${run.input_tokens} / 出力 ${run.output_tokens} トークン`}
        </p>
      </div>
      <p className="flex flex-wrap items-center gap-1.5">
        <LabelBadges labels={labels} />
        <Badge variant="secondary">
          {run.http_status === null ? word : `${word}（${run.http_status}）`}
        </Badge>
      </p>
    </li>
  );
}
