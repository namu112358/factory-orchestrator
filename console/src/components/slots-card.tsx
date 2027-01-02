import { cn } from "cn";

import { QueryErrorNote } from "@/components/error-note";
import { HomeCard, HomeLink } from "@/components/home-card";
import { IssueLink } from "@/components/issue-link";
import { Badge } from "@/components/ui/badge";

import { isMine, type Lane, type Slots } from "../lib/slots.ts";
import type { RepositoryStatus, Standing } from "../lib/status-api.ts";
import { formatShortTime } from "../lib/words.ts";

const UNKNOWN = "不明";
const CHECKING = "確かめ中";
const NOT_STARTING = "起動しません";
/** 環境の値で決めた大きい数は、マス目が細くなりすぎて数えられないので、数だけを出す */
const MOST_CELLS = 20;

const shown = (count: number | null): string => (count === null ? UNKNOWN : String(count));

const freeWords = (free: number | null, { checking }: Slots): string =>
  checking ? CHECKING : shown(free);

type Props = Readonly<{
  me: string;
  status: RepositoryStatus;
  slots: Slots | undefined;
  error: Error | null;
}>;

export function SlotsCard({ me, status, slots, error }: Props) {
  const running = status.issues.filter((issue) => issue.slot !== null && isMine(issue, me));
  return (
    <HomeCard
      title="今の枠"
      note="あなたの分"
      action={<HomeLink to="/settings">枠を変える</HomeLink>}
    >
      <QueryErrorNote error={error} />
      {slots === undefined ? (
        <p className="p-(--card-spacing) text-muted-foreground">読み込んでいます…</p>
      ) : (
        <SlotsBody slots={slots} live={status.mode === "live"} />
      )}
      {running.length > 0 && <Running repository={status.repository} issues={running} />}
      <p className="border-t px-(--card-spacing) py-3 text-xs text-muted-foreground">
        PR の検査とレビューを待つ間も、枠を使います。
        {status.read_at !== null &&
          `${formatShortTime(status.read_at)} の一覧に、その後の見直しを重ねています。`}
      </p>
    </HomeCard>
  );
}

function SlotsBody({ slots, live }: Readonly<{ slots: Slots; live: boolean }>) {
  const { lanes, used, limit, free, total, others } = slots;
  const count = others.reduce((all, [, n]) => all + n, 0);
  return (
    <>
      <dl className="flex flex-wrap gap-x-16 gap-y-3 px-(--card-spacing) py-4">
        <Figure title="動いている AI" value={shown(used)} unit={used === null ? "" : "本"} />
        <Figure
          title="空いている枠"
          value={live ? freeWords(free, slots) : NOT_STARTING}
          unit={`/ ${shown(limit)}`}
        />
      </dl>
      {others.length > 0 && (
        <p className="px-(--card-spacing) pb-4 text-muted-foreground">
          ほかの人の分が {count} 本動いています（
          {others.map(([name, n]) => `${name} ${n}`).join("・")}）。
        </p>
      )}
      {total !== null && (
        <p className="px-(--card-spacing) pb-4 text-muted-foreground">
          全部の仕事と全員を合わせて {total} 件までなので、空きはその残りより多くなりません。
        </p>
      )}
      <ul className="border-t px-(--card-spacing)">
        {lanes.map((lane) => (
          <LaneRow
            key={lane.kind}
            lane={lane}
            free={live ? `空き ${freeWords(lane.free, slots)}` : NOT_STARTING}
          />
        ))}
      </ul>
    </>
  );
}

function Figure({ title, value, unit }: Readonly<{ title: string; value: string; unit: string }>) {
  return (
    <div>
      <dt className="text-muted-foreground">{title}</dt>
      <dd className="text-2xl font-semibold tabular-nums">
        {value} <span className="text-sm font-normal text-muted-foreground">{unit}</span>
      </dd>
    </div>
  );
}

function LaneRow({ lane, free }: Readonly<{ lane: Lane; free: string }>) {
  const { title, limit } = lane;
  return (
    <li
      aria-label={title}
      className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-5 gap-y-2 py-3 not-first:border-t @3xl/main:grid-cols-[19rem_minmax(0,1fr)_8rem]"
    >
      <h3>{title}</h3>
      <Cells lane={lane} />
      <p className="text-right tabular-nums @3xl/main:col-start-3">
        <span className="font-medium">{free}</span>{" "}
        <span className="text-muted-foreground">/ {shown(limit)}</span>
      </p>
    </li>
  );
}

/** 塗りと点線の枠で分け、色だけで伝えない */
function Cells({ lane: { used, limit } }: Readonly<{ lane: Lane }>) {
  const place =
    "col-span-2 row-start-2 @3xl/main:col-span-1 @3xl/main:col-start-2 @3xl/main:row-start-1";
  if (used === null || limit === null) return null;
  if (limit > MOST_CELLS) return null;
  return (
    <div
      role="img"
      aria-label={`${limit} 枠のうち ${used} 枠を使用`}
      className={cn("grid auto-cols-[minmax(0,3rem)] grid-flow-col gap-1", place)}
    >
      {Array.from({ length: limit }, (_, i) => (
        <span
          key={i}
          className={cn(
            "h-6 rounded-sm",
            i < used ? "bg-success-text" : "border border-dashed border-muted-foreground/60",
          )}
        />
      ))}
    </div>
  );
}

type RunningProps = Readonly<{ repository: string; issues: readonly Standing[] }>;

function Running({ repository, issues }: RunningProps) {
  return (
    <ul aria-label="動いている Issue" className="border-t px-(--card-spacing)">
      {issues.map((issue) => (
        <li
          key={issue.issue}
          className="flex flex-wrap items-center gap-x-3 gap-y-1 py-3 not-first:border-t"
        >
          <IssueLink repository={repository} issue={issue} />
          <Badge variant="success">{issue.state}</Badge>
          {issue.since !== null && (
            <span className="text-xs text-muted-foreground tabular-nums sm:ml-auto">
              {formatShortTime(issue.since)} から
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}
