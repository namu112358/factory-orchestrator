/** PR を Ready にする書き込みを、受け手があきらめたときの人待ち */
import type { ReadyRequest } from "../dispatch/core/dispatch.ts";
import { applyPlan, waiting } from "./core/plan-ledger.ts";
import type { Ledger, PlanAction } from "./core/plan.ts";
import type { PlanHost } from "./plan-host.ts";

type Ledgers = { load(issue: number): Ledger; save(ledger: Ledger): void };

/** 見直しを通らずに人待ちを書くので、作り直しの途中かをここでも見る。ready_key は、次の見直しがもう一度頼めるように消す */
export function waitReady(
  host: PlanHost,
  ledgers: Ledgers,
  { issue, sha }: ReadyRequest,
  now: number,
): void {
  const ledger = ledgers.load(issue);
  if (!waiting(ledger) && host.remakes().mark(issue) !== null) {
    const reason = "ready-failed";
    const wait: PlanAction = { type: "wait", issue, reason, labelWritten: false, run: null, sha };
    ledgers.save(applyPlan(ledger, [wait], now));
    host.enterHuman(issue, "help", now);
  }
  host.sql.exec("UPDATE plan_issues SET ready_key = NULL WHERE issue = ?", issue);
}
