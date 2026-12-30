import { useQuery } from "@tanstack/react-query";

import { ModeSign } from "@/components/mode-sign";
import { Stopped } from "@/components/status-card";

import { restsQuery } from "../lib/api.ts";
import { restWords, summaryWords } from "../lib/home-words.ts";
import type { Slots } from "../lib/slots.ts";
import { type RepositoryStatus } from "../lib/status-api.ts";
import { troublesOf } from "../lib/status-words.ts";

type Props = Readonly<{
  account: string;
  me: string;
  status: RepositoryStatus;
  /** 数の設定を読んでいる間は undefined。読み終えてから理由を言う（途中で文が替わらないように） */
  slots: Slots | undefined;
}>;

/** ひとことの状況。止まっている理由があれば、数より先に出す */
export function HomeSummary({ account, me, status, slots }: Props) {
  const { data } = useQuery(restsQuery(account));
  const rests = data?.repositories.find((r) => r.repository === status.repository)?.rests ?? [];
  const troubles = [...troublesOf(status, Date.now()), ...restWords(status.mode, rests)];
  return (
    <section className="grid gap-2 text-sm" aria-label="ひとことの状況">
      {troubles.map((words) => (
        <Stopped key={words}>{words}</Stopped>
      ))}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p className="flex items-center gap-1.5 font-medium">
          <ModeSign mode={status.mode} />
        </p>
        <p>{slots === undefined ? "読み込んでいます…" : summaryWords(status, me, slots)}</p>
      </div>
    </section>
  );
}
