import { record } from "../../flow/core/schema.ts";
import { bodyIssues } from "../../github/core/linked.ts";
import {
  checkRunShape,
  isoTime,
  nested,
  present,
  pullShape,
  read,
  reviewShape,
  rows,
  text,
  userShape,
} from "../../github/core/schema.ts";

const bodyShape = record({ body: text });
const mergedShape = nested({ merged_by: userShape });
const commitShape = record({
  sha: text,
  commit: nested({ author: nested({ date: isoTime }) }),
});
const runsShape = record({ check_runs: rows(checkRunShape) });

/** issues: 本文が結んでいる Issue */
export type MergedPull = {
  pr: number;
  mergedAt: number;
  title: string | null;
  issues: number[];
};

const isRelease = (ref: string | null): boolean => ref?.startsWith("release-please--") === true;

/** 閉じた PR の一覧の 1 ページから、since の後にマージしたもの（版の PR は除く）。done: 続きのページに、もう無い */
export function mergedPulls(json: unknown, since: number): { pulls: MergedPull[]; done: boolean } {
  // rows は形の合わない行も null で残すので、2 つの読みの行は同じ並び
  const bodies = read(rows(bodyShape), json) ?? [];
  const page = read(rows(pullShape), json) ?? [];
  return {
    pulls: page.flatMap((pull, i) => {
      if (pull?.number == null || pull.merged_at === null || pull.merged_at < since) return [];
      if (isRelease(pull.head.ref)) return [];
      const issues = bodyIssues(bodies[i]?.body ?? null, pull.base.repo.full_name);
      return [{ pr: pull.number, mergedAt: pull.merged_at, title: pull.title, issues }];
    }),
    // 更新の新しい順。マージの後にしか更新は進まないので、since より前の更新から先に、since の後のマージは無い
    done: page.filter(present).some(({ updated_at }) => (updated_at ?? since) < since),
  };
}

/** 控え（known）と結びの違う PR だけ（毎時読み直すので、同じものは書かない） */
export function changedLinks(
  pulls: readonly MergedPull[],
  known: readonly { pr: number; issue: number }[],
): { pr: number; issues: number[] }[] {
  const linked = (pr: number): number[] => known.filter((k) => k.pr === pr).map((k) => k.issue);
  const key = (issues: readonly number[]): string => issues.toSorted((a, b) => a - b).join(",");
  return pulls
    .filter(({ pr, issues }) => key(issues) !== key(linked(pr)))
    .map(({ pr, issues }) => ({ pr, issues }));
}

/** bot でない人がマージした・承認した（取り消された承認は数えない）。マージした人が分からなければ、自動とは数えない */
export function byPerson(pull: unknown, reviews: unknown): boolean {
  const by = read(mergedShape, pull)?.merged_by.type;
  if (by !== "Bot") return true;
  return (read(rows(reviewShape), reviews) ?? [])
    .filter(present)
    .some(({ state, user }) => state === "APPROVED" && user.type !== "Bot");
}

export function commitsOf(json: unknown): { shas: string[]; firstAt: number | null } {
  const commits = (read(rows(commitShape), json) ?? []).filter(present);
  const times = commits.flatMap(({ commit }) => commit.author.date ?? []);
  return {
    shas: commits.flatMap(({ sha }) => sha ?? []),
    firstAt: times.length === 0 ? null : Math.min(...times),
  };
}

/** その App の、そのチェックが、1 度でも不合格にしたか（同じ commit で流し直して通っても、突き返しは起きている） */
export function failedOnce(json: unknown, check: { name: string; appSlug: string }): boolean {
  return (read(runsShape, json)?.check_runs ?? [])
    .filter(present)
    .some(
      ({ app, name, conclusion }) =>
        app.slug === check.appSlug && name === check.name && conclusion === "failure",
    );
}
