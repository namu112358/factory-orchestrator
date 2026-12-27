import { useMutation } from "@tanstack/react-query";
import { useState } from "react";

import { ErrorNote } from "@/components/error-note";
import { LabelBadges } from "@/components/label-badges";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";

import { type LabelTrial as Trial, tryLabels } from "../lib/api.ts";
import { LABEL_MODEL_WORDS } from "../lib/words.ts";

type Props = Readonly<{ account: string; repository: string; instructions: string }>;

/** 書いている指示を、保存せずに過去の Issue で試す */
export function LabelTrial({ account, repository, instructions }: Props) {
  const [models, setModels] = useState(["claude-sonnet-5-6", "claude-opus-5-6"]);
  const trial = useMutation({
    mutationFn: (text: string) => tryLabels(account, { repository, instructions: text, models }),
  });
  const text = instructions.trim();
  const toggle = (model: string) =>
    setModels((chosen) =>
      Object.keys(LABEL_MODEL_WORDS).filter((name) => (name === model) !== chosen.includes(name)),
    );
  return (
    <section className="grid gap-3" aria-label="過去の Issue で試す">
      <div>
        <h3 className="text-sm font-medium">過去の Issue で試す</h3>
        <p className="text-sm text-muted-foreground">
          上の指示を、ラベルのそろった最近の Issue 5 件で見立てます。保存せず、GitHub
          にも何も書きません。Claude API の費用がかかります。
        </p>
      </div>
      <fieldset className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
        <legend className="sr-only">試すモデル</legend>
        {Object.entries(LABEL_MODEL_WORDS).map(([model, name]) => (
          <label key={model} className="flex min-h-10 items-center gap-2 sm:min-h-0">
            <Checkbox checked={models.includes(model)} onCheckedChange={() => toggle(model)} />
            {name}
          </label>
        ))}
      </fieldset>
      <Button
        type="button"
        variant="outline"
        className="h-10 sm:h-8 sm:w-fit"
        disabled={trial.isPending || models.length === 0}
        onClick={() => trial.mutate(text)}
      >
        {trial.isPending ? "見立てています…（1 分ほど）" : "試す"}
      </Button>
      <ErrorNote error={trial.error} />
      {trial.data !== undefined && trial.variables !== text && (
        <p className="text-sm text-warning-text">下は、指示を書き換える前に試した結果です。</p>
      )}
      {trial.data !== undefined && <Answers trial={trial.data} />}
    </section>
  );
}

function Answers({ trial: { models, answers } }: Readonly<{ trial: Trial }>) {
  return (
    <ul aria-label="試した結果" className="divide-y rounded-lg border">
      {answers.map(({ issue, title, current, chosen }) => (
        <li key={issue} className="grid gap-2 p-3 text-sm">
          <p className="wrap-anywhere">
            #{issue}　{title}
          </p>
          <Seen name="今のラベル" labels={current} />
          {models.map((model, index) => (
            <Seen
              key={model}
              name={LABEL_MODEL_WORDS[model] ?? model}
              labels={chosen[index] ?? null}
              base={current}
            />
          ))}
        </li>
      ))}
    </ul>
  );
}

const changedFrom = (labels: string, base: string): string[] =>
  labels.split(",").filter((label) => !base.split(",").includes(label));

type SeenProps = Readonly<{ name: string; labels: string | null; base?: string }>;

function Seen({ name, labels, base }: SeenProps) {
  const changed = labels === null || base === undefined ? [] : changedFrom(labels, base);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-muted-foreground">{name}</span>
      {labels === null ? "見立てを取れませんでした" : <LabelBadges labels={labels} />}
      {changed.length > 0 && (
        <span className="text-warning-text">今と違う: {changed.join("・")}</span>
      )}
    </div>
  );
}
