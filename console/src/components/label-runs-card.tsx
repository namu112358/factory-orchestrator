import { LabelBadges } from "@/components/label-badges";
import { LabelRecord } from "@/components/label-record";
import { SettingsCard } from "@/components/settings-card";

import type { LabelRun } from "../lib/api.ts";
import { LABEL_RESULT_WORDS, LABEL_SOURCE_WORDS } from "../lib/words.ts";

export function LabelRunsCard({ runs }: Readonly<{ runs: readonly LabelRun[] }>) {
  return (
    <SettingsCard
      title="最近のラベル付け"
      description="作られた Issue に選んだラベルです。"
      error={null}
    >
      {runs.length === 0 && <p>まだ選んでいません。</p>}
      <ul aria-label="最近のラベル付け">
        {runs.map((run) => (
          <Run key={`${run.repository}#${run.issue}`} run={run} />
        ))}
      </ul>
    </SettingsCard>
  );
}

function Run({ run }: Readonly<{ run: LabelRun }>) {
  // 人が付けていた種類には付けないので、付けた回では、選んだものでなく付けたものを出す
  const labels = run.result === "written" ? run.added : run.labels;
  const tokens = `　入力 ${run.input_tokens} / 出力 ${run.output_tokens} トークン`;
  return (
    <LabelRecord
      record={run}
      word={LABEL_RESULT_WORDS[run.result] ?? run.result}
      source={run.source === null ? "" : (LABEL_SOURCE_WORDS[run.source] ?? run.source)}
      note={run.model === null ? "" : tokens}
    >
      {labels !== "" && (
        <p className="flex flex-wrap gap-1.5">
          <LabelBadges labels={labels} />
        </p>
      )}
    </LabelRecord>
  );
}
