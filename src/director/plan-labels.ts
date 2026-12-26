/**
 * 見直しのラベルの書き込みに足すもの（整えの回の終わりのラベルと、確定した見立て）と、見立ての控え
 * （plan_issues の assessed_at・assess_labels）の読み書き。決まりは docs/design/director.md の「見立ての確定」
 */
import type { LabelSync } from "../dispatch/core/dispatch.ts";
import {
  type AssessDiff,
  type Assessment,
  encodeAssessment,
  wroteAssessment,
} from "../flow/core/assessment.ts";
import { LABELS } from "../flow/core/labels.ts";
import { WRITTEN_LABELS } from "../flow/core/rules.ts";
import type { Job, Phase, StatusLabel, WrittenLabel } from "../flow/core/types.ts";
import type { Observed } from "../github/core/observe.ts";
import { addingNow } from "./core/label-of.ts";
import type { Plan } from "./core/plan.ts";
import type { IssueRow } from "./plan-store.ts";

type Sql = Pick<SqlStorage, "exec">;

/** plan のラベルの書き込みに、整えの回の終わりで書くラベルと、確定した見立ての差分を足す */
export function labelChange(
  p: Plan,
  { pending, assess }: { pending: StatusLabel[]; assess: AssessDiff },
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
  return { add, remove, adding };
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
 * 係が自動で拾った整えでは解かない（人が頼まないのに、確定した見立てが動くため）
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
