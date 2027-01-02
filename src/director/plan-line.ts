/** Issue ごとの、自動で進める上限（plan_issues の auto_line・wide_run）。決まりは docs/design/director.md の「見立ての確定」 */
import { autoLineOf, type AutoStage } from "../flow/core/auto-stage.ts";
import type { AutoLine } from "../flow/core/flow.ts";
import { interactiveNote, researchedNote } from "../flow/core/interactive-note.ts";
import { handsOver } from "../flow/core/triage.ts";
import type { Action, Job } from "../flow/core/types.ts";
import { wideNote } from "../flow/core/wide-note.ts";
import type { Observed } from "../github/core/observe.ts";
import { refinedIn } from "./core/next-work.ts";
import type { Ledger } from "./core/plan.ts";
import type { IssueRow, PlanSql } from "./plan-store.ts";

/**
 * 今の段階と、書き手の信頼から決まる上限。分割で作った子は bot が書くので、元の Issue の書き手も見る。整えが本文を書き換えるので、
 * 最初に読んだ値を控えて使う。控えも印も無ければ、分割の記録で見る。記録を読めていなければ、子でないと言えないので標準の上限にし、
 * 一時の失敗で下がったままにならないように、控えない
 */
export function lineNow(
  sql: PlanSql,
  head: IssueRow,
  { stage }: { stage: AutoStage },
  seen: Pick<Observed, "authorTrust" | "splitOrigin" | "splitRecorded">,
): AutoLine {
  const recorded = seen.splitRecorded === true ? "untrusted" : null;
  const origin = head.split_origin ?? seen.splitOrigin ?? recorded;
  if (head.split_origin !== origin)
    sql.exec("UPDATE plan_issues SET split_origin = ? WHERE issue = ?", origin, head.issue);
  const originTrusted = origin === "trusted" || (origin === null && seen.splitRecorded === false);
  return autoLineOf(stage, seen.authorTrust === "trusted" && originTrusted);
}

const setLine = (sql: PlanSql, issue: number, line: AutoLine): void => {
  sql.exec("UPDATE plan_issues SET auto_line = ? WHERE issue = ?", line, issue);
};

/** 整えの回が実装に回したときの上限（人が直に回した Issue では null） */
const passedLine = (head: IssueRow, ledger: Ledger): AutoLine | null =>
  refinedIn(ledger) ? head.auto_line : null;

/**
 * 整え・実装を起動するときの上限を残す。整えの回が実装に回した Issue は、進めたときの上限のままにする（後で標準に戻しても、
 * 合図の付いた実装を途中で止めない）
 */
export function noteFiredLine(
  sql: PlanSql,
  { head, ledger, fire }: { head: IssueRow; ledger: Ledger; fire: { job: Job } | undefined },
  line: AutoLine,
): void {
  if (fire?.job === "refine") setLine(sql, head.issue, line);
  if (fire?.job === "implement") setLine(sql, head.issue, passedLine(head, ledger) ?? line);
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
  const beyondAuto = line === "wide" && handsOver(labels, "auto");
  if (!beyondAuto || head.wide_run === run) return;
  sql.exec(
    "UPDATE plan_issues SET wide_run = ?, note_run = ? WHERE issue = ?",
    run,
    run,
    head.issue,
  );
}

/** 整えか調査の回の終わりの決まった文のコメント（その回に 1 回だけ。答えたら印を消す） */
export function closingNote(sql: PlanSql, head: IssueRow, ledger: Ledger): Action | null {
  const { issue, note_run: run } = head;
  if (run === null) return null;
  sql.exec("UPDATE plan_issues SET note_run = NULL WHERE issue = ?", issue);
  return { type: "comment", issue, run, body: noteBody(head, ledger, run) };
}

function noteBody(head: IssueRow, ledger: Ledger, run: number): string {
  if (head.wide_run === run) return wideNote(run);
  const researched = ledger.runs.find((r) => r.run === run)?.end === "researched";
  return researched ? researchedNote(run) : interactiveNote(run);
}
