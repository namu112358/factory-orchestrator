/** 人が離れている間（AFK）に Approve を待っていた PR の印を、PR の台帳に付け外しする（Issue #2308） */
import type { Observed } from "../github/core/observe.ts";
import type { PullLedger } from "../github/pull-ledger.ts";
import { awaitMark } from "./core/conflict-hold.ts";
import type { PlanHost } from "./plan-host.ts";

/** 始まりをもう見た AFK（ログイン名 → 始まり） */
const SEEN_KEY = "afk.seen";

/** 担当者は、台帳に写す前の、今読んだもので決める */
export function noteAwaiting(
  host: PlanHost,
  issue: number,
  { labels, assignees, pull }: Observed,
): void {
  if (pull === null) return;
  const pulls: PullLedger = host.pulls();
  const mark = pulls.awaitMark(pull.number);
  const since = host.afk(issue, host.now(), assignees)?.since ?? null;
  const next = awaitMark({ labels, pull }, mark, since);
  if (next !== mark) pulls.markAwaiting(pull.number, next);
}

/**
 * 始まりを初めて見た AFK があれば、その AFK の効く PR を 1 回だけ見直しに積む（離れる前から待っていて動きの無い PR は、ほかに
 * 見直すきっかけが無く、印が付かない）。会話で進めた PR は担当者が台帳に無いことがあるので、分からないものも積む。
 * D1 を読めないときは控えが空なので、もう見たことも忘れない
 */
export function reviewLeft(host: PlanHost, signal: (issue: number) => void): void {
  const now = host.now();
  const away = host.away(now);
  if (away.length === 0) return;
  const seen = host.kv.get<Record<string, number>>(SEEN_KEY) ?? {};
  if (away.every(({ login, since }) => seen[login] === since)) return;
  host.kv.put(SEEN_KEY, Object.fromEntries(away.map(({ login, since }) => [login, since])));
  const pulls: PullLedger = host.pulls();
  for (const issue of pulls.openTargets(host.naming().prAuthor)) {
    const unknown = host.owners().assignees(issue) === null;
    if (unknown || host.afk(issue, now) !== null) signal(issue);
  }
}
