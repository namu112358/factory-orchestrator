import { LabelBadges } from "@/components/label-badges";
import { LabelRecord } from "@/components/label-record";
import { SettingsCard } from "@/components/settings-card";

import type { LabelOpinion } from "../lib/api.ts";
import { OPINION_RESULT_WORDS } from "../lib/words.ts";

export function LabelOpinionsCard({ opinions }: Readonly<{ opinions: readonly LabelOpinion[] }>) {
  return (
    <SettingsCard
      title="リファインメントの後の見立て"
      description="整えた後の本文を、ラベル付けの AI にも見立てさせた結果です。"
      more="危険度か手間が食い違えば、重いほうを採ります（「記録だけ」のリポジトリでは、採らずに残すだけ）。2 つめが取れないときは、リファインメントの見立てで進めます。"
      error={null}
    >
      {opinions.length === 0 && <p>まだありません。</p>}
      <ul aria-label="最近のリファインメントの後の見立て">
        {opinions.map((opinion) => (
          <Opinion key={`${opinion.repository}#${opinion.issue}#${opinion.run}`} {...opinion} />
        ))}
      </ul>
    </SettingsCard>
  );
}

function Opinion(shown: LabelOpinion) {
  return (
    <LabelRecord
      record={shown}
      word={OPINION_RESULT_WORDS[shown.result] ?? shown.result}
      strong={shown.result === "raised"}
    >
      <dl className="grid gap-1.5 sm:grid-cols-[auto_1fr] sm:gap-x-3">
        <Line name="リファインメント" labels={shown.refined} />
        {shown.opinion !== "" && <Line name="ラベル付けの AI" labels={shown.opinion} />}
        <Line name="採ったもの" labels={shown.adopted} />
      </dl>
    </LabelRecord>
  );
}

const Line = ({ name, labels }: Readonly<{ name: string; labels: string }>) => (
  <>
    <dt className="text-muted-foreground">{name}</dt>
    <dd className="flex flex-wrap gap-1.5">
      <LabelBadges labels={labels} />
    </dd>
  </>
);
