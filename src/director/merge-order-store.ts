/** 人が離れている間（AFK）に Approve を待っていた PR の印を、PR の台帳に付け外しする（Issue #2308） */
import type { Observed } from "../github/core/observe.ts";
import type { PullLedger } from "../github/pull-ledger.ts";
import { awaitMark } from "./core/conflict-hold.ts";
import type { PlanHost } from "./plan-host.ts";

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
