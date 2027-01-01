/**
 * 見直しのラベルの書き込みに足すもの（整えか調査の回の終わりのラベルと、確定した見立て）と、見立ての控え
 * （plan_issues の assessed_at・assess_labels）・整えか調査の回が付けた next:human の控え（handed_back）の読み書き。決まりは docs/design/director.md
 */
import type { LabelSync } from "../dispatch/core/dispatch.ts";
import {
  type AssessDiff,
  assessDiff,
  assessedLabels,
  type Assessment,
  encodeAssessment,
  wroteAssessment,
} from "../flow/core/assessment.ts";
import { LABELS } from "../flow/core/labels.ts";
import { WRITTEN_LABELS } from "../flow/core/rules.ts";
import { handsOver } from "../flow/core/triage.ts";
import {
  type DoneOutcome,
  handedToHuman,
  type Job,
  type Phase,
  type StatusLabel,
  type WrittenLabel,
} from "../flow/core/types.ts";
import type { Observed } from "../github/core/observe.ts";
import {
  addingLeft,
  addingNow,
  askedAgain,
  encodeAdding,
  type HandedBack,
  handedBy,
  handedNext,
  parseAdding,
  refinedLabels,
  removingNow,
} from "./core/label-of.ts";
import type { PlanSettings } from "./core/plan-ledger.ts";
import type { Plan } from "./core/plan.ts";
import { handLine, lineNow, notePassed } from "./plan-line.ts";
import type { IssueRow } from "./plan-store.ts";

type Sql = Pick<SqlStorage, "exec">;

/** plan のラベルの書き込みに、整えか調査の回の終わりで書くラベルと、確定した見立ての差分を足す */
export function labelChange(
  p: Plan,
  { pending, assess, handed }: { pending: StatusLabel[]; assess: AssessDiff; handed: HandedBack },
  labels: Observed["labels"],
): { add: WrittenLabel[]; remove: WrittenLabel[]; adding: StatusLabel[] } {
  const labelWrite = p.actions.find((a) => a.type === "labels");
  const add: WrittenLabel[] = labelWrite?.type === "labels" ? [...labelWrite.add] : [];
  const remove: WrittenLabel[] =
    labelWrite?.type === "labels"
      ? (labelWrite.remove.filter((l) =>
          WRITTEN_LABELS.includes(l as StatusLabel),
        ) as StatusLabel[])
      : [];
  // 閉じた Issue には書かない（控えも捨てる）
  const adding = addingNow(p.phase, pending, labels);
  for (const label of adding) if (!add.includes(label)) add.push(label);
  if (p.phase !== "done") {
    add.push(...assess.add);
    remove.push(...assess.remove);
  }
  // 起動はここで決めず、next:human を外すだけにする。外れた後は、人が外したときと同じ決まりで進み、外れた後に人が
  // 付け直した next:human は、いつもどおり止める
  if (p.phase === "human-driven" && askedAgain(handed, labels)) remove.push(LABELS.human);
  return { add, remove: removingNow(p.phase, pending, remove), adding };
}

const setHanded = (sql: Sql, issue: number, handed: HandedBack): void => {
  sql.exec("UPDATE plan_issues SET handed_back = ? WHERE issue = ?", handed, issue);
};

/** 整えか調査の回が人に渡して終わったら、付ける next:human とコメントを控える。ほかの終わり方なら、前の回の控えを捨てる */
export function handBack(sql: Sql, issue: number, run: number, outcome: DoneOutcome): void {
  const handed = handedToHuman(outcome);
  setHanded(sql, issue, handed ? handedBy(outcome) : null);
  if (handed) sql.exec("UPDATE plan_issues SET note_run = ? WHERE issue = ?", run, issue);
}

/**
 * 整えの回が実装に回した Issue の、確定した見立て（確定の後に人が替えたラベルも含む）が自動で進める上限（lineNow）の外なら、人に渡した終わり方に
 * 書き替える。next:implement を書く前の 1 度だけ見る（後から人が付けた next:implement には従うため）。閉じた Issue には何も
 * 書かないので、渡さない
 */
export function handOver(
  sql: Sql,
  head: IssueRow,
  seen: Pick<Observed, "open" | "labels" | "authorTrust" | "splitOrigin" | "splitRecorded">,
  settings: Pick<PlanSettings, "stage">,
): void {
  const { issue } = head;
  const line = lineNow(sql, head, settings, seen);
  if (!seen.open || !addingLeft(parseAdding(head.mode_add), seen.labels).includes(LABELS.implement))
    return;
  const [last] = sql
    .exec<{ run: number; end: string | null }>(
      "SELECT run, end FROM plan_runs WHERE issue = ? ORDER BY run DESC LIMIT 1",
      issue,
    )
    .toArray();
  if (last?.end !== "refined") return;
  const labels = assessedLabels(seen.labels, assessDiff(head.assess_labels, seen.labels));
  const judged = handLine(head, last.run, line);
  if (!handsOver(labels, judged)) {
    notePassed(sql, head, { run: last.run, line: judged, labels });
    return;
  }
  const outcome = "refined-interactive";
  sql.exec("UPDATE plan_runs SET end = ? WHERE issue = ? AND run = ?", outcome, issue, last.run);
  sql.exec(
    "UPDATE plan_issues SET mode_add = ? WHERE issue = ?",
    encodeAdding(refinedLabels(outcome)),
    issue,
  );
  handBack(sql, issue, last.run, outcome);
}

const SIGNALS: ReadonlySet<string> = new Set([
  LABELS.human,
  LABELS.refine,
  LABELS.research,
  LABELS.implement,
]);

/** 前の見直しが送った写し（labels_key）が、人が付け直しうるラベル（合図と next:human）を外すものか */
export function removesSignal(labelsKey: string | null): boolean {
  if (labelsKey === null) return false;
  const { remove } = JSON.parse(labelsKey) as { remove: string[] };
  return remove.some((l) => SIGNALS.has(l));
}

/** 今の姿で控えを進める。答えは進めた後の控え */
export function noteHanded(
  sql: Sql,
  head: IssueRow,
  labels: Observed["labels"],
  pending: StatusLabel[],
): HandedBack {
  const handed = handedNext(head.handed_back, labels, pending);
  if (handed !== head.handed_back) setHanded(sql, head.issue, handed);
  return handed;
}

/** next:human を外し終えたら控えを消す（外した直後に人が付け直しても、整えか調査の回が付けたものと読まない） */
export function handedWritten(sql: Sql, sync: LabelSync): void {
  if (sync.remove.includes(LABELS.human)) setHanded(sql, sync.issue, null);
}

/** `/done` の見立てを確定する。もう確定していれば、来た値は捨てる */
export function settleAssessment(
  sql: Sql,
  issue: number,
  assessment: Assessment | undefined,
  now: number,
): void {
  if (assessment === undefined) return;
  sql.exec(
    "UPDATE plan_issues SET assessed_at = ?, assess_labels = ? WHERE issue = ? AND assessed_at IS NULL",
    now,
    encodeAssessment(assessment),
    issue,
  );
}

const clearAssessment = (sql: Sql, issue: number): void => {
  sql.exec(
    "UPDATE plan_issues SET assessed_at = NULL, assess_labels = NULL WHERE issue = ?",
    issue,
  );
};

/**
 * 人が next:refine を付けて頼んだ整えを起動するときは、確定を解く（本文が変われば、前の見立ては合わない）。
 * 自動で拾った整えでは解かない（人が頼まないのに、確定した見立てが動くため）
 */
export function reopenAssessment(
  sql: Sql,
  head: IssueRow,
  fired: Job | undefined,
  labels: Observed["labels"],
): void {
  if (head.assessed_at === null || fired !== "refine" || !labels.includes(LABELS.refine)) return;
  clearAssessment(sql, head.issue);
}

const dropPending = (sql: Sql, issue: number): void => {
  sql.exec("UPDATE plan_issues SET assess_labels = NULL WHERE issue = ?", issue);
};

/** 確定を書き終えたら控えを消す（書いた後に人が替えたラベルを、戻さない） */
export function assessmentWritten(sql: Sql, sync: LabelSync): void {
  if (wroteAssessment([...sync.add, ...sync.remove])) dropPending(sql, sync.issue);
}

/**
 * 今の姿がもうそろっていれば、書き終えたのと同じ。閉じた Issue には書かず、書けなかった確定は取り消す
 * （残すと、開き直して整え直しても、新しい見立てを捨ててラベルが付かないままになる）
 */
export function dropSettled(sql: Sql, head: IssueRow, phase: Phase, diff: AssessDiff): void {
  if (head.assess_labels === null) return;
  if (diff.add.length + diff.remove.length === 0) {
    dropPending(sql, head.issue);
  } else if (phase === "done") {
    clearAssessment(sql, head.issue);
  }
}
