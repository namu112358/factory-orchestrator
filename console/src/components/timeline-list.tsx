import {
  ArrowRightIcon,
  GitMergeIcon,
  type LucideIcon,
  RocketIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { IssueLink, PullLink } from "@/components/issue-link";
import { Badge } from "@/components/ui/badge";

import type { Mode } from "../lib/api.ts";
import { MODE_LOOK } from "../lib/mode.ts";
import type { TimelineItem, TimelineKind } from "../lib/timeline-api.ts";
import { formatShortTime, JOB_WORDS, MODE_WORDS } from "../lib/words.ts";

type Props = Readonly<{
  items: readonly TimelineItem[];
  /** いくつものリポジトリが混ざるときは、行ごとに名前を出す */
  named: boolean;
}>;

export function TimelineList({ items, named }: Props) {
  return (
    <ul>
      {items.map((item) => (
        <li key={item.id} className="flex gap-3 px-(--card-spacing) py-3 not-first:border-t">
          <Entry item={item} named={named} />
        </li>
      ))}
    </ul>
  );
}

type Of<K extends TimelineKind> = Readonly<{
  item: Extract<TimelineItem, { kind: K }>;
  named: boolean;
}>;

function Entry({ item, named }: Readonly<{ item: TimelineItem; named: boolean }>) {
  switch (item.kind) {
    case "run": {
      return <Run item={item} named={named} />;
    }
    case "merge": {
      return <Merge item={item} named={named} />;
    }
    case "mode": {
      return <ModeChange item={item} named={named} />;
    }
  }
}

type RowProps = Readonly<{
  Icon: LucideIcon;
  /** アイコンの代わりに読み上げる、記録の種類 */
  label: string;
  item: TimelineItem;
  named: boolean;
  /** 時刻に添えるもの */
  note: string | null;
  children: ReactNode;
}>;

function Row({ Icon, label, item: { at, repository }, named, note, children }: RowProps) {
  const notes = [formatShortTime(at), named ? repository : null, note];
  return (
    <>
      <Icon
        className="mt-0.5 size-4 shrink-0 text-muted-foreground"
        role="img"
        aria-label={label}
      />
      <div className="grid min-w-0 flex-1 gap-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">{children}</div>
        <p className="text-xs text-muted-foreground wrap-anywhere">
          {notes.filter((text) => text !== null).join("　")}
        </p>
      </div>
    </>
  );
}

function Run({ item, named }: Of<"run">) {
  const { repository, issue, title, job, end } = item;
  return (
    <Row Icon={RocketIcon} label="起動" item={item} named={named} note={end}>
      <IssueLink repository={repository} issue={{ issue, ...(title !== null && { title }) }} />
      {job !== null && <Badge variant="outline">{JOB_WORDS[job] ?? job}</Badge>}
      {end === null && <Badge variant="info">動いている</Badge>}
    </Row>
  );
}

function Merge({ item, named }: Of<"merge">) {
  const { repository, pr, title, by_person: byPerson } = item;
  return (
    <Row Icon={GitMergeIcon} label="マージ" item={item} named={named} note={null}>
      <PullLink repository={repository} pr={pr} title={title ?? undefined} />
      <Badge variant={byPerson ? "secondary" : "success"}>
        {byPerson ? "人が承認かマージをした" : "人の操作なし"}
      </Badge>
    </Row>
  );
}

const isMode = (mode: string): mode is Mode => Object.hasOwn(MODE_WORDS, mode);
const modeWord = (mode: string): string => (isMode(mode) ? MODE_WORDS[mode] : mode);

function ModeChange({ item, named }: Of<"mode">) {
  const { from_mode: from, to_mode: to, changed_by: by } = item;
  return (
    <Row Icon={SlidersHorizontalIcon} label="切り替え" item={item} named={named} note={by}>
      <Badge variant="outline">{modeWord(from)}</Badge>
      <ArrowRightIcon className="size-3.5" role="img" aria-label="から" />
      <Badge variant={isMode(to) ? MODE_LOOK[to].tone : "secondary"}>{modeWord(to)}</Badge>
    </Row>
  );
}
