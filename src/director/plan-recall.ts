/**
 * 人の名義の PR を作り直す途中の Issue の、回と枠。見直しを止めている間は枠を空けるものが無いので、ここで空ける
 * （docs/design/director.md の「人の名義の PR を作り直す途中」）
 */
import { gateWork } from "./core/gate.ts";
import { runDeadlineOf } from "./core/live-run.ts";
import { lastRun, recalled } from "./core/plan-ledger.ts";
import type { Ledger } from "./core/plan.ts";
import type { PlanHost } from "./plan-host.ts";
import { dropTaken, issueRow } from "./plan-store.ts";
import { dropTouch, touchLedgers } from "./plan-touch.ts";
import { occupies } from "./plan-views.ts";

/** 台帳と合図の口（src/director/plan.ts の PlanEngine） */
type Engine = {
  load(issue: number): Ledger;
  save(ledger: Ledger): void;
  signal(issue: number, cause: string, urgent: boolean, now: number, at?: number): void;
  wakeNow(cause: string, now: number): void;
};

/**
 * 枠と、触るファイルの重なりの印を空ける（空けたら true）。待ちの番に戻すのは、作り直しを終えた後の見直しで、出し直しにも
 * 枠を取り直させるため（plan-owner.ts の waitOf）。途中の間の待ちは、枠の候補に数えない（plan-store.ts の gateRows）
 */
function yieldSlot(host: PlanHost, ledger: Ledger, now: number): boolean {
  const { issue } = ledger;
  const head = issueRow(host.sql, issue);
  if (head === null || !occupies(head.turn, head.passed === 1)) return false;
  host.sql.exec(
    "UPDATE plan_issues SET turn = 'waiting', waiting_since = ? WHERE issue = ?",
    now,
    issue,
  );
  host.enqueue({
    kind: "transition",
    id: crypto.randomUUID(),
    issue,
    from: head.turn,
    to: "waiting",
    reason: "plan:remake",
    run: lastRun(ledger),
    deliveryId: null,
    at: now,
    processedAt: now,
    work: gateWork({ phase: null, job: ledger.runs.at(-1)?.job ?? null }),
  });
  // 解けた待ちは、呼ぶ側が枠の空きと一緒に起こす
  dropTouch(touchLedgers(host, now), issue, () => undefined);
  return true;
}

/** まだ取られていない回を引き上げ、枠を空ける。空いた枠の待ちは、呼ぶ側（RemakeStore.begin）が起こす */
export function recallRun(host: PlanHost, engine: Engine, issue: number, now: number): void {
  const got = issueRow(host.sql, issue) && recalled(engine.load(issue), now);
  if (got === null) return;
  engine.save(got.ledger);
  host.enqueue({ kind: "run-end", issue, run: got.run, end: "superseded", at: now });
  yieldSlot(host, got.ledger, now);
}

/**
 * 作り直しの途中なので見送った見直し。取られて動いていた回が終わったか期限を過ぎていれば、枠を空ける。期限を過ぎた回を、
 * ここでは終えない（PR を開いた後に止まった回かは GitHub を読まないと分からず、期限切れで終えると実装を出し直す）。
 * まだ動いていれば、期限に見直す（見送った見直しは、積んであった期限の合図も消すため）。答えは、GitHub を読んだ回数
 */
export function skipReview(host: PlanHost, engine: Engine, issue: number, now: number): 0 {
  host.transaction(() => {
    dropTaken(host.sql, issue);
    if (issueRow(host.sql, issue)?.turn !== "ai") return;
    const ledger = engine.load(issue);
    const due = runDeadlineOf(ledger.runs);
    if (due !== null && now < due) engine.signal(issue, "deadline", true, now, due);
    else if (yieldSlot(host, ledger, now)) engine.wakeNow("remake", now);
  });
  return 0;
}
