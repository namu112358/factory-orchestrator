/** Issue ごとの、自動で進める上限（plan_issues の auto_line・wide_run）。決まりは docs/design/director.md の「見立ての確定」 */
import { autoLineOf, type AutoStage } from "../flow/core/auto-stage.ts";
import type { AutoLine } from "../flow/core/flow.ts";
import { interactiveNote } from "../flow/core/interactive-note.ts";
import { handsOver } from "../flow/core/triage.ts";
import type { Job } from "../flow/core/types.ts";
import { wideNote } from "../flow/core/wide-note.ts";
import type { Observed } from "../github/core/observe.ts";
import { refinedIn } from "./core/next-work.ts";
import type { Ledger } from "./core/plan.ts";
import type { IssueRow, PlanSql } from "./plan-store.ts";

/**
 * 今の段階と、書き手の信頼から決まる上限。分割で作った子は bot が書くので、元の Issue の書き手も見る。整えが本文を書き換えるので、
 * 最初に読んだ値を控えて使う
 */
export function lineNow(
  sql: PlanSql,
  head: IssueRow,
  { stage }: { stage: AutoStage },
  { authorTrust, splitOrigin = null }: Pick<Observed, "authorTrust" | "splitOrigin">,
): AutoLine {
  const origin = head.split_origin ?? splitOrigin;
  if (head.split_origin !== origin)
    sql.exec("UPDATE plan_issues SET split_origin = ? WHERE issue = ?", origin, head.issue);
  return autoLineOf(stage, authorTrust === "trusted" && origin !== "untrusted");
}

const setLine = (sql: PlanSql, issue: number, line: AutoLine): void => {
  sql.exec("UPDATE plan_issues SET auto_line = ? WHERE issue = ?", line, issue);
};

/**
 * 整え・実装を起動するときの上限を残す。整えの回が実装に回した Issue は、進めたときの上限のままにする（後で標準に戻しても、
 * 合図の付いた実装を途中で止めない）
 */
export function noteFiredLine(
  sql: PlanSql,
  { head, ledger, fire }: { head: IssueRow; ledger: Ledger; fire: { job: Job } | undefined },
  line: AutoLine,
): void {
  const job = fire?.job;
  const kept = job === "implement" && head.auto_line !== null && refinedIn(ledger);
  if (kept || (job !== "refine" && job !== "implement")) return;
  setLine(sql, head.issue, line);
}

/** 整えの回を人に渡すかを決める上限。一度進めた回は、合図を書き終える前に段階が戻っても、進めたときの上限で見る */
export const handLine = (head: IssueRow, run: number, line: AutoLine): AutoLine =>
  head.wide_run === run ? "wide" : line;

/** 人に渡さずに実装へ進めた。標準の上限なら人に渡していたときだけ、どの段階で進めたかを Issue に 1 回だけ書く */
export function notePassed(
  sql: PlanSql,
  head: IssueRow,
  { run, line, labels }: { run: number; line: AutoLine; labels: readonly string[] },
): void {
  setLine(sql, head.issue, line);
  if (line !== "wide" || !handsOver(labels, "auto") || head.wide_run === run) return;
  sql.exec(
    "UPDATE plan_issues SET wide_run = ?, note_run = ? WHERE issue = ?",
    run,
    run,
    head.issue,
  );
}

/** 整えの回の終わりに、オーケストレーターが書く決まった文 */
export const noteBody = (head: IssueRow, run: number): string =>
  head.wide_run === run ? wideNote(run) : interactiveNote(run);
