/** カンバンの列とカード（docs/design/console.md の「カンバン」）。止まっている所の判定は standing.ts に任せる */
import type { SnapshotIssue } from "../../flow/core/issue-snapshot.ts";
import type { Phase } from "../../flow/core/types.ts";
import { blocksOf } from "./blocks.ts";
import { goalOf } from "./goals.ts";
import { type Review, standingOf, withReviews } from "./standing.ts";

type Column = "wait" | "plan" | "build" | "review" | "you" | "merged";
type Role = "plan" | "build" | "review" | "fix" | "guide";

type Card = {
  /** どの Issue にも結べない PR なら null */
  issue: number | null;
  pr: number | null;
  /** 分からなければ null（画面は番号で出す） */
  title: string | null;
  column: Column;
  /** 動いていなければ null */
  role: Role | null;
  state: string;
  since: number | null;
  reason: string | null;
  todo: string | null;
  /** 同じリポジトリの親の Issue（無いか、分からなければ null） */
  parent: number | null;
};

/** 子が 1 つ以上ある、開いている Issue */
type Epic = {
  issue: number;
  title: string;
  /** total と completed は控えの値のまま（閉じた子と、別のリポジトリの子も入る） */
  total: number;
  completed: number;
  /** 開いている子のうち、自動に回っていないもの */
  later: number;
} & ReturnType<typeof goalOf>;

/** 待たせている Issue が今どこにいるか。控えに無ければ、どれも null。PR がマージされたばかりなら、state だけ */
type Blocking = ReturnType<typeof blocksOf>["blocks"][number] & {
  place: Standing["place"] | null;
  state: string | null;
  todo: string | null;
};

/** issues: ブランチの名前か本文で結んだ Issue */
export type MergedPull = {
  pr: number;
  merged_at: number;
  issues: readonly number[];
  title: string | null;
};

const MERGED = "マージ済み";

type Setting = Parameters<typeof standingOf>[1];
type Listed = Parameters<typeof standingOf>[0];
type Standing = ReturnType<typeof standingOf>;

/** 人の番と、自動に回っていないものを除いた、状態ごとの列。会話の AI が進めるものは columnOf が分ける */
const COLUMN: Readonly<Record<Phase, Column>> = {
  "refine-wait": "wait",
  refining: "plan",
  "research-wait": "wait",
  researching: "plan",
  "implement-wait": "wait",
  implementing: "build",
  "review-wait": "review",
  "approve-wait": "review",
  "fix-wait": "build",
  fixing: "build",
  "human-wait": "wait",
  "human-driven": "build",
  done: "build",
};

/** 列に入れないものは null */
function columnOf({ phase }: Listed, { place }: Standing): Column | null {
  if (place === "person") return "you";
  if (place === "manual") return null;
  if (phase === null) return place === "running" ? "build" : "wait";
  return COLUMN[phase];
}

const ROLE: Readonly<Partial<Record<Column, Role>>> = {
  plan: "plan",
  build: "build",
  review: "review",
};

function roleOf({ phase }: Listed, column: Column, { place }: Standing): Role | null {
  if (column === "you") return "guide";
  if (place !== "running" || phase === "fix-wait") return null;
  return phase === "fixing" ? "fix" : (ROLE[column] ?? null);
}

const PULL_PHASES: ReadonlySet<Phase | null> = new Set([
  "review-wait",
  "approve-wait",
  "fix-wait",
  "fixing",
]);

/**
 * 状態を見た（seenAt）後に、待っていた PR がマージされた。見直しが来れば状態が変わるが、止めたリポジトリでは、ずっと来ない。
 * 人待ちは、マージで解けない理由もあるので、移さない。since は、見直しても状態が同じなら進まないので使わない
 */
const justMerged = (
  { phase }: Listed,
  { pr, seenAt }: { pr: number | null; seenAt: number },
  merged: readonly MergedPull[],
): boolean => PULL_PHASES.has(phase) && merged.some((m) => m.pr === pr && seenAt < m.merged_at);

/** open: 開いている Issue の列（列に入れないものは null） */
function endedBy({ issues }: MergedPull, open: ReadonlyMap<number, Column | null>) {
  if (issues.length === 0) return [null];
  const closed = issues.filter((issue) => !open.has(issue));
  if (closed.length > 0) return closed;
  // 親の Epic も本文に並ぶので、開いているものだけなら、進んでいる Issue が無いときに、新しいほうの 1 つに寄せる
  return issues.some((issue) => open.get(issue) !== null) ? [] : [Math.max(...issues)];
}

function mergedCard(
  { pr, title, merged_at }: MergedPull,
  issue: number | null,
  listed: ReadonlyMap<number | null, SnapshotIssue>,
): Card {
  return {
    issue,
    pr,
    title: listed.get(issue)?.title ?? title,
    column: "merged",
    role: null,
    state: MERGED,
    since: merged_at,
    reason: null,
    todo: null,
    parent: listed.get(issue)?.parent ?? null,
  };
}

function mergedCards(
  merged: readonly MergedPull[],
  open: ReadonlyMap<number, Column | null>,
  listed: ReadonlyMap<number | null, SnapshotIssue>,
): Card[] {
  const cards = merged
    .toSorted((a, b) => a.merged_at - b.merged_at || a.pr - b.pr)
    .flatMap((pull) => endedBy(pull, open).map((issue) => mergedCard(pull, issue, listed)));
  // 同じ Issue は、後のもので上書きする
  return [...new Map(cards.map((card) => [card.issue ?? `pr-${card.pr}`, card])).values()];
}

type Going = {
  issue: Listed;
  pr: number | null;
  standing: Standing;
  column: Column | null;
  /** 待っていた PR がマージされたので、今の列には出さない */
  moved: boolean;
};

function goingCard({ issue, pr, standing, column }: Going, live: boolean): Card[] {
  if (column === null) return [];
  return [
    {
      issue: issue.issue,
      pr,
      title: issue.title,
      column,
      // standingOf は、会話の AI が進めるものを、動かしていないリポジトリでも進行中と返す
      role: live ? roleOf(issue, column, standing) : null,
      state: standing.state,
      since: issue.since,
      reason: standing.reasons[0] ?? null,
      todo: standing.todo,
      parent: issue.parent,
    },
  ];
}

/** 全体から終わった数とカードを引いて出すと、終わった数は毎時の控えなので、マージした直後の子まで「これから」に入る */
function epicsOf(open: readonly Going[], closed: ReadonlySet<number>): Epic[] {
  const later = open.filter(({ column }) => column === null).map(({ issue }) => issue.parent);
  const staying = open.filter(({ moved }) => !moved);
  return open.flatMap(({ issue: { issue, title, children } }) => {
    if (children === null || children.total === 0) return [];
    const own = staying.filter((child) => child.issue.parent === issue);
    return [
      {
        issue,
        title,
        ...children,
        later: later.filter((parent) => parent === issue).length,
        ...goalOf(children, own, closed),
      },
    ];
  });
}

function blockingOf(going: Going | undefined): Omit<Blocking, "issue" | "title" | "waiting"> {
  if (going === undefined) return { place: null, state: null, todo: null };
  if (going.moved) return { place: null, state: MERGED, todo: null };
  const { place, state, todo } = going.standing;
  return { place, state, todo };
}

/**
 * readAt: 控えを読んだ時刻。manual: 自動に回っていない Issue の数。today: 今日の始まり。
 * merged: 今日か、控えを読んだ後にマージした PR。昨日のものは、待っていた Issue を列から外すのにだけ使う
 */
export function boardOf(
  listed: readonly SnapshotIssue[],
  read: {
    readAt: number;
    today: number;
    setting: Setting;
    reviews: ReadonlyMap<number, readonly Review[]>;
    pulls: ReadonlyMap<number, number>;
    merged: readonly MergedPull[];
  },
): { manual: number; cards: Card[]; epics: Epic[]; blocks: Blocking[]; unknown: number[] } {
  const { readAt, today, setting, reviews, pulls, merged } = read;
  const open = listed.flatMap((before): Going[] => {
    const later = reviews.get(before.issue) ?? [];
    const issue = withReviews(before, later);
    if (issue === null) return [];
    const seenAt = Math.max(readAt, ...later.map(({ at }) => at));
    const pr = pulls.get(before.issue) ?? null;
    const moved = justMerged(issue, { pr, seenAt }, merged);
    const standing = standingOf(issue, setting);
    return [{ issue, pr, standing, column: columnOf(issue, standing), moved }];
  });
  const going = open.filter(({ moved }) => !moved);
  const columns = new Map(going.map(({ issue, column }) => [issue.issue, column]));
  const cards = going.flatMap((one) => goingCard(one, setting.mode === "live"));
  const ended = merged.filter(({ merged_at }) => merged_at >= today);
  const byNumber = new Map(listed.map((issue) => [issue.issue, issue]));
  const closed = new Set(byNumber.keys());
  for (const { issue } of open) closed.delete(issue.issue);
  const { blocks, unknown } = blocksOf(
    open.map(({ issue }) => issue),
    closed,
  );
  const standing = new Map(open.map((one) => [one.issue.issue, one]));
  return {
    manual: going.length - cards.length,
    cards: [...cards, ...mergedCards(ended, columns, byNumber)],
    epics: epicsOf(open, closed),
    blocks: blocks.map((block) => ({ ...block, ...blockingOf(standing.get(block.issue)) })),
    unknown,
  };
}
