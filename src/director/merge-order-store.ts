/** 人が離れている間（AFK）に Approve を待っていた PR の印を、PR の台帳に付け外しする（Issue #2308） */
import { loginKey } from "../flow/core/person.ts";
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
 * 始まりを初めて見た人がいれば、その人が担当で AFK の効く PR を見直しに積む（離れる前から待っていて動きの無い PR は、ほかに見直す
 * きっかけが無く、印が付かない）。会話で進めた PR は担当者が台帳に無いことがあるので、分からないものは、だれの始まりでも積む。
 * D1 を読めないときは控えが空なので、もう見たことも忘れない
 */
export function reviewLeft(
  host: PlanHost,
  engine: { signal(issue: number, cause: string, urgent: boolean, now: number, at: number): void },
): void {
  const now = host.now();
  const away = host.away(now);
  const seen = host.kv.get<Record<string, number>>(SEEN_KEY) ?? {};
  const left = new Set(away.filter((a) => seen[a.login] !== a.since).map((a) => a.login));
  if (left.size === 0) return;
  host.kv.put(SEEN_KEY, Object.fromEntries(away.map(({ login, since }) => [login, since])));
  const pulls: PullLedger = host.pulls();
  for (const issue of pulls.openTargets(host.naming().prAuthor)) {
    const on = host.owners().assignees(issue);
    const starts = on?.some((name) => left.has(loginKey(name))) && host.afk(issue, now) !== null;
    if (on === null || starts) engine.signal(issue, "afk-started", false, now, now);
  }
}
