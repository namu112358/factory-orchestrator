import { LabelBadges } from "@/components/label-badges";
import { SettingsCard } from "@/components/settings-card";
import { Badge } from "@/components/ui/badge";

import type { LabelOpinion } from "../lib/api.ts";
import { formatTime, OPINION_RESULT_WORDS } from "../lib/words.ts";

export function LabelOpinionsCard({ opinions }: Readonly<{ opinions: readonly LabelOpinion[] }>) {
  return (
    <SettingsCard
      title="リファインメントの後の見立て"
      description="整えた後の本文を、ラベル付けの AI にも見立てさせます。危険度か手間が食い違えば、重いほうを採ります（「記録だけ」のリポジトリでは、採らずに残すだけ）。2 つめが取れないときは、リファインメントの見立てで進めます。"
      error={null}
    >
      {opinions.length === 0 && <p>まだありません。</p>}
      <ul aria-label="最近のリファインメントの後の見立て">
        {opinions.map((opinion) => (
          <li
            key={`${opinion.repository}#${opinion.issue}#${opinion.run}`}
            className="grid gap-2 py-3 not-first:border-t"
          >
            <Opinion {...opinion} />
          </li>
        ))}
      </ul>
    </SettingsCard>
  );
}

function Opinion(shown: LabelOpinion) {
  const word = OPINION_RESULT_WORDS[shown.result] ?? shown.result;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium wrap-anywhere">
          {shown.repository}#{shown.issue}
        </p>
        <Badge variant={shown.result === "raised" ? "default" : "secondary"}>
          {shown.http_status === null ? word : `${word}（${shown.http_status}）`}
        </Badge>
      </div>
      <dl className="grid gap-1.5 text-sm sm:grid-cols-[auto_1fr] sm:gap-x-3">
        <Line name="リファインメント" labels={shown.refined} />
        {shown.opinion !== "" && <Line name="ラベル付けの AI" labels={shown.opinion} />}
        <Line name="採ったもの" labels={shown.adopted} />
      </dl>
      <p className="text-xs text-muted-foreground wrap-anywhere">
        {formatTime(shown.updated_at)}
        {shown.model !== null && `　${shown.model}`}
        {shown.key_tail !== null && `（キー …${shown.key_tail}）`}
      </p>
    </>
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
