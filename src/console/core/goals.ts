/** 目的（Epic）を、止まっている・詰まりがない・中が全部終わり、に分ける（docs/design/console.md の「カンバン」） */
import type { SnapshotIssue } from "../../flow/core/issue-snapshot.ts";
import { isUnknown } from "./blocks.ts";
import type { standingOf } from "./standing.ts";

/**
 * 止まっている目的が待っているもの。numbers は、person・stopped・start では子、blocked では前提の Issue、person-pull では PR。
 * unknown: 番号の分からない前提（numbers は、それを待つ子）・start: どの子も、自動に回す合図が無い
 */
type Wait = {
  on: "person" | "blocked" | "unknown" | "person-pull" | "stopped" | "start";
  numbers: number[];
};
type Goal = { stage: "done" | "stuck" | "clear"; waits: Wait[] };

/** 開いている子 */
type Child = {
  issue: Pick<SnapshotIssue, "issue" | "blockers" | "linkedHold">;
  standing: Pick<ReturnType<typeof standingOf>, "place" | "hold">;
};

const ORDER: readonly Wait["on"][] = ["person", "blocked", "unknown", "person-pull", "stopped"];

const CLEAR: Goal = { stage: "clear", waits: [] };

type Read = (issue: Child["issue"], closed: ReadonlySet<number>) => Wait[];

/** 放っておいても進む待ち（順番・ファイルの重なり・見直し）は、置かない */
const HELD = new Map<Child["standing"]["hold"], Read>([
  [
    "blocked",
    (issue, closed) => {
      // 控えの後に前提が全部閉じたら、次の見直しで始まるので、待ちに数えない
      const numbers = (issue.blockers?.issues ?? []).filter((blocker) => !closed.has(blocker));
      const known: Wait[] = numbers.length > 0 ? [{ on: "blocked", numbers }] : [];
      return isUnknown(issue) ? [...known, { on: "unknown", numbers: [issue.issue] }] : known;
    },
  ],
  [
    "person-pull",
    ({ linkedHold }) => [{ on: "person-pull", numbers: linkedHold === null ? [] : [linkedHold] }],
  ],
  ["stopped", ({ issue }) => [{ on: "stopped", numbers: [issue] }]],
]);

function waitsOf({ issue, standing }: Child, closed: ReadonlySet<number>): Wait[] {
  if (standing.place === "person") return [{ on: "person", numbers: [issue.issue] }];
  return HELD.get(standing.hold)?.(issue, closed) ?? [];
}

/**
 * 順に待つ子どうしの番号が並ぶと、元の待ちが埋もれるので、前提を待っている子は除く。
 * どれも残らないときは、番号の分からない前提が元の待ちなら blocked ごと省き、それも無ければ（輪など）除かない
 */
function rootsOf(waits: readonly Wait[], children: readonly Child[]): Wait[] {
  const blocked = new Set(
    children.filter(({ standing }) => standing.hold === "blocked").map(({ issue }) => issue.issue),
  );
  const unknown = waits.some(({ on }) => on === "unknown");
  return waits.flatMap((wait) => {
    if (wait.on !== "blocked") return [wait];
    const numbers = wait.numbers.filter((blocker) => !blocked.has(blocker));
    if (numbers.length > 0) return [{ ...wait, numbers }];
    return unknown ? [] : [wait];
  });
}

const merged = (on: Wait["on"], waits: readonly Wait[]): Wait[] => {
  const same = waits.filter((wait) => wait.on === on);
  if (same.length === 0) return [];
  const numbers = new Set(same.flatMap((wait) => wait.numbers));
  return [{ on, numbers: [...numbers].toSorted((a, b) => a - b) }];
};

/** 放っておいても進むものが 1 つも無く、どの子も自動に回っていない */
function startOf(children: readonly Child[]): Wait[] {
  const idle = children.every(({ standing }) => standing.place === "manual");
  return idle
    ? merged(
        "start",
        children.map(({ issue }) => ({ on: "start", numbers: [issue.issue] })),
      )
    : [];
}

/** closed: 控えの後に閉じたと分かった Issue */
export function goalOf(
  { total, completed }: { total: number; completed: number },
  children: readonly Child[],
  closed: ReadonlySet<number>,
): Goal {
  if (completed >= total) return { stage: "done", waits: [] };
  if (children.some(({ standing }) => standing.place === "running")) return CLEAR;
  const found = children.flatMap((child) => waitsOf(child, closed));
  const held = rootsOf(
    ORDER.flatMap((on) => merged(on, found)),
    children,
  );
  const waits = held.length > 0 ? held : startOf(children);
  return waits.length > 0 ? { stage: "stuck", waits } : CLEAR;
}
