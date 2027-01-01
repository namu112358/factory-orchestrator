import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  CircleAlertIcon,
  CirclePauseIcon,
  ClockIcon,
  type LucideIcon,
  RefreshCwIcon,
  ScrollTextIcon,
  SplitIcon,
  UserIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { ApprovedPolicies } from "@/components/approved-policies";
import { QueryErrorNote } from "@/components/error-note";
import { IssueLink } from "@/components/issue-link";
import { PolicyDialog } from "@/components/policy-dialog";
import { RepositoryHeading } from "@/components/repository-heading";
import { SplitDialog } from "@/components/split-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";

import { policiesQuery, type Proposal } from "../lib/policy-api.ts";
import { type Split, splitsOf, splitsQuery } from "../lib/split-api.ts";
import { type RepositoryStatus, type Standing, statusQuery } from "../lib/status-api.ts";
import { troublesOf } from "../lib/status-words.ts";
import { formatShortTime } from "../lib/words.ts";

const PLACES = [
  { place: "person", title: "人の番", Icon: UserIcon, tone: "destructive" },
  { place: "waiting", title: "着手の待ち", Icon: ClockIcon, tone: "warning" },
  { place: "running", title: "自動で進行中", Icon: RefreshCwIcon, tone: "success" },
] as const;

type Props = Readonly<{ account: string; status: RepositoryStatus }>;

/** 分け終えた案は一覧から消える。分け始めた案が減ったら、行を読み直す */
function useSplits(account: string, repository: string) {
  const { data, error } = useQuery(splitsQuery(account));
  const plans = splitsOf(data, repository);
  const queryClient = useQueryClient();
  const started = plans.filter((s) => s.stage !== "waiting").map((s) => s.issue);
  const key = started.join(",");
  useEffect(() => {
    if (key === "") return;
    return () => void queryClient.invalidateQueries({ queryKey: statusQuery(account).queryKey });
  }, [queryClient, account, key]);
  const [opened, setOpened] = useState<Split | null>(null);
  return { error, plans, opened, setOpened };
}

export function StatusCard({ account, status }: Props) {
  const { repository, issues } = status;
  const on = (place: Standing["place"]) => issues.filter((i) => i.place === place);
  const { data, error } = useQuery(policiesQuery(account));
  const policies = data?.repositories.find((r) => r.repository === repository);
  const proposals = policies?.proposals ?? [];
  // 承認して一覧から消えた後も、ダイアログの中の知らせを読めるように、開いた案をここに残す
  const [opened, setOpened] = useState<Proposal | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const splits = useSplits(account, repository);
  const approved = useRef<HTMLDivElement>(null);
  const titleOf = (issue: number) => issues.find((i) => i.issue === issue)?.title;
  const mine = new Set(on("person").map((i) => i.issue));
  const buttonsOf = (waits: (plan: { issue: number }) => boolean) => ({
    proposals: proposals.filter(waits).map((p) => openProposal(p, setOpened)),
    splits: splits.plans.filter(waits).map((s) => openSplit(s, splits.setOpened)),
  });
  const others = buttonsOf((plan) => !mine.has(plan.issue));
  return (
    <Card ref={card} tabIndex={-1} className="gap-0 pb-0 outline-none">
      <CardContent className="grid gap-2 pb-4">
        <RepositoryHeading name={repository} mode={status.mode} />
        <Freshness status={status} />
        <QueryErrorNote error={error ?? splits.error} />
      </CardContent>
      {PLACES.map(({ place, ...look }) => (
        <Section
          key={place}
          {...look}
          repository={repository}
          issues={on(place)}
          buttonsOf={(issue) =>
            place === "person" && Object.values(buttonsOf((plan) => plan.issue === issue))
          }
        />
      ))}
      <Others title="方針の案" Icon={ScrollTextIcon} buttons={others.proposals} />
      <Others title="分割の案" Icon={SplitIcon} buttons={others.splits} />
      <div ref={approved} tabIndex={-1}>
        {policies && <ApprovedPolicies {...{ account, policies, titleOf }} after={approved} />}
      </div>
      <Manual repository={repository} issues={on("manual")} />
      {opened !== null && (
        <PolicyDialog
          {...{ account, repository }}
          title={titleOf(opened.issue)}
          admin={policies?.admin ?? false}
          proposal={opened}
          after={card}
          onClose={() => setOpened(null)}
        />
      )}
      {splits.opened !== null && (
        <SplitDialog
          {...{ account, repository, after: card, split: splits.opened }}
          onClose={() => splits.setOpened(null)}
        />
      )}
    </Card>
  );
}

function Freshness({ status }: Readonly<{ status: RepositoryStatus }>) {
  const paused = status.mode === "paused";
  const troubles = troublesOf(status, Date.now()).map((words) => (
    <Stopped key={words}>{words}</Stopped>
  ));
  if (status.read_at === null) {
    return (
      <>
        {troubles}
        <p className="text-muted-foreground">
          {paused
            ? "止めているので、読み取りません。見るには「動かし方と枠」の画面で「shadow」か「running」にします。"
            : "まだ読み取っていません。本体の Worker が毎時読み取ります。"}
        </p>
      </>
    );
  }
  return (
    <>
      {paused && (
        <p className="text-muted-foreground">
          止めているので、一覧は止める前のものです。続けるには「動かし方と枠」の画面で「running」にします。
        </p>
      )}
      {troubles}
      <p className="text-xs text-muted-foreground">
        {formatShortTime(status.read_at)} の一覧　開いている Issue {status.issues.length}{" "}
        件　最後の自動の起動{" "}
        {status.last_fired_at === null ? "なし" : formatShortTime(status.last_fired_at)}
      </p>
    </>
  );
}

export function Stopped({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <p className="flex gap-1.5 font-medium text-destructive">
      <CircleAlertIcon className="mt-0.5 size-4 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

type Tone = "destructive" | "warning" | "success" | "secondary";
type HeadingProps = { title: string; Icon: LucideIcon; tone: Tone; count: number };

function SectionHeading({ title, Icon, tone, count }: Readonly<HeadingProps>) {
  return (
    <h3 className="flex items-center gap-2 font-medium">
      <Badge variant={tone} className="size-6 rounded-md p-0 [&>svg]:size-3.5!">
        <Icon />
      </Badge>
      {title}
      <span className="font-normal text-muted-foreground tabular-nums">{count} 件</span>
    </h3>
  );
}

type IssuesProps = { repository: string; issues: readonly Standing[] };
type SectionProps = IssuesProps &
  Omit<HeadingProps, "count"> & {
    /** 行から開ける、方針の案と分割の案 */
    buttonsOf: (issue: number) => ReactNode;
  };

function Section(props: Readonly<SectionProps>) {
  const { title, Icon, tone, repository, issues, buttonsOf } = props;
  if (issues.length === 0) return null;
  return (
    <section className="grid gap-1 border-t px-(--card-spacing) py-4" aria-label={title}>
      <SectionHeading title={title} Icon={Icon} tone={tone} count={issues.length} />
      <ul>
        {issues.map((issue) => (
          <li key={issue.issue} className="grid gap-1 py-3 not-first:border-t last:pb-0">
            <div className="flex flex-wrap items-center gap-2">
              <IssueLink repository={repository} issue={issue} />
              <Badge variant={tone}>{issue.state}</Badge>
              <TraceLink repository={repository} pr={issue.pr} />
              {issue.since !== null && (
                <span className="text-xs text-muted-foreground tabular-nums sm:ml-auto">
                  {formatShortTime(issue.since)} から
                </span>
              )}
            </div>
            <Next issue={issue} />
            {buttonsOf(issue.issue)}
          </li>
        ))}
      </ul>
    </section>
  );
}

function TraceLink({ repository, pr }: Readonly<{ repository: string; pr: number | null }>) {
  if (pr === null) return null;
  return (
    <Link
      to="/trace"
      search={({ account }) => ({ account, repository, pr })}
      className="text-xs text-info underline-offset-4 hover:underline"
    >
      PR #{pr} のトレース
    </Link>
  );
}

/** 人がすることがあれば、それを先に出し、理由は畳む。無ければ、理由だけを出す */
function Next({ issue }: Readonly<{ issue: Standing }>) {
  const who = issue.people.length === 0 ? "" : `（${issue.people.join("・")}）`;
  const reason = issue.reasons.join("。");
  return (
    <>
      {issue.todo !== null && (
        <p className="wrap-anywhere">
          次{who}: {issue.todo}
        </p>
      )}
      {/* 進行中は見出しで分かる。待ちには、人がすることのある Issue も混ざるので書く */}
      {issue.todo === null && issue.place === "waiting" && <p>次: 自動で進みます</p>}
      {issue.retry_at !== null && (
        <p className="text-muted-foreground wrap-anywhere">
          次の動かし直し: {formatShortTime(issue.retry_at)} ごろ（検査が付けば、しません）
        </p>
      )}
      {issue.todo === null ? (
        <p className="text-muted-foreground wrap-anywhere">{reason}</p>
      ) : (
        <details className="text-muted-foreground">
          <summary className="w-fit cursor-pointer text-xs">理由</summary>
          <p className="pt-1 wrap-anywhere">{reason}</p>
        </details>
      )}
    </>
  );
}

/** 件数が多く、理由は数種類なので、いちばん先に片付ける理由ごとにまとめる */
function Manual({ repository, issues }: Readonly<IssuesProps>) {
  if (issues.length === 0) return null;
  const groups = Map.groupBy(issues, (issue) => issue.reasons[0] ?? "");
  const sorted = [...groups].toSorted(([, a], [, b]) => b.length - a.length);
  return (
    <section
      className="grid gap-3 border-t px-(--card-spacing) py-4"
      aria-label="自動に回っていない"
    >
      <SectionHeading
        title="自動に回っていない"
        Icon={CirclePauseIcon}
        tone="secondary"
        count={issues.length}
      />
      {sorted.map(([reason, group]) => (
        <details key={reason} className="rounded-lg border px-3 py-2.5">
          <summary className="cursor-pointer wrap-anywhere">
            {group.length} 件　{reason}
            <span className="block pl-4 text-muted-foreground">次: {group[0]?.todo}</span>
          </summary>
          <ul className="grid gap-2 pt-3 pl-4">
            {group.map((issue) => (
              <li key={issue.issue}>
                <IssueLink repository={repository} issue={issue} />{" "}
                <TraceLink repository={repository} pr={issue.pr} />
                {issue.reasons.length > 1 && (
                  <p className="text-xs text-muted-foreground wrap-anywhere">
                    ほかの理由: {issue.reasons.slice(1).join("。")}
                  </p>
                )}
              </li>
            ))}
          </ul>
        </details>
      ))}
    </section>
  );
}

const openButton = (issue: number, words: string, onClick: () => void) => (
  <Button key={issue} variant="outline" className="h-10 w-fit sm:h-8" onClick={onClick}>
    #{issue} の{words}
  </Button>
);
const openProposal = (proposal: Proposal, onOpen: (proposal: Proposal) => void) =>
  openButton(proposal.issue, "方針の案を読む", () => onOpen(proposal));
const PROGRESS = { waiting: "", building: "（分けています）", stopped: "（途中で止まりました）" };
const openSplit = (split: Split, onOpen: (split: Split) => void) =>
  openButton(split.issue, `分割の案を見る${PROGRESS[split.stage]}`, () => onOpen(split));

type OthersProps = Readonly<Pick<HeadingProps, "title" | "Icon"> & { buttons: ReactNode[] }>;

/** 案を待つ間も自動で進む Issue や、控えにまだ無い Issue があるので、「人の番」に行の無い案をここに出す */
function Others({ buttons, ...look }: OthersProps) {
  if (buttons.length === 0) return null;
  return (
    <section className="grid gap-3 border-t px-(--card-spacing) py-4" aria-label={look.title}>
      <SectionHeading {...look} tone="secondary" count={buttons.length} />
      {buttons}
    </section>
  );
}
