/**
 * 見直しのラベルの書き込みに足すもの（整えか調査の回の終わりのラベルと、確定した見立て）と、見立ての控え
 * （plan_issues の assessed_at・assess_labels）・整えか調査の回が付けた next:human の控え（handed_back）・調査の始まりの合図を
 * 外し中の印（research_taking）の読み書き。決まりは docs/design/director.md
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
import type { AutoLine } from "../flow/core/flow.ts";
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
import { researchAskOf } from "./core/auto-research.ts";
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
  takenNow,
  takingNext,
} from "./core/label-of.ts";
import type { PlanSettings } from "./core/plan-ledger.ts";
import type { Plan } from "./core/plan.ts";
import { handLine, lineNow, notePassed } from "./plan-line.ts";
import type { IssueRow } from "./plan-store.ts";

type Sql = Pick<SqlStorage, "exec">;

type Extra = {
  pending: StatusLabel[];
  assess: AssessDiff;
  handed: HandedBack;
  taking: boolean;
};

/** plan のラベルの書き込みに、整えか調査の回の終わりで書くラベルと、調査の始まりに外す合図と、確定した見立ての差分を足す */
export function labelChange(
  p: Plan,
  { pending, assess, handed, taking }: Extra,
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
  remove.push(...takenNow(taking, labels));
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

const setTaking = (sql: Sql, issue: number, taking: boolean): void => {
  sql.exec("UPDATE plan_issues SET research_taking = ? WHERE issue = ?", taking ? 1 : null, issue);
};

const isTaking = (sql: Sql, issue: number): boolean =>
  sql.exec("SELECT 1 FROM plan_issues WHERE issue = ? AND research_taking = 1", issue).toArray()
    .length > 0;

/**
 * 今の姿で「外し中」の印を進める。答えは、この見直しで合図を外すか。調査を起動した見直しでは外さない（起動に失敗したら、
 * 調査は始まらない）
 */
function noteTaking(
  sql: Sql,
  head: IssueRow,
  labels: Observed["labels"],
  fired: { job: Job } | undefined,
): boolean {
  const before = head.research_taking === 1;
  const after = takingNext(before, labels, fired?.job === "research");
  if (after !== before) setTaking(sql, head.issue, after);
  return before && after;
}

/** 調査を起動できなかったので、合図を残す */
export const keepSignals = (sql: Sql, issue: number): void => setTaking(sql, issue, false);

const setResearchAsk = (sql: Sql, issue: number, run: number | null): void => {
  sql.exec("UPDATE plan_issues SET research_ask = ? WHERE issue = ?", run, issue);
};

/**
 * 整えか調査の回が人に渡して終わったら、付ける next:human とコメントを控える。ほかの終わり方なら、前の回の控えを捨てる。
 * research: 人に渡す代わりに調査に回す頼み（無ければ、前の回の頼みを捨てる）
 */
export function handBack(
  sql: Sql,
  issue: number,
  { run, outcome, research }: { run: number; outcome: DoneOutcome; research?: true | undefined },
): void {
  setResearchAsk(sql, issue, research === true ? run : null);
  const handed = handedToHuman(outcome);
  setHanded(sql, issue, handed ? handedBy(outcome, isTaking(sql, issue)) : null);
  if (handed) sql.exec("UPDATE plan_issues SET note_run = ? WHERE issue = ?", run, issue);
}

/** 人に渡した終わりの書き込み（next:human とコメント）を控える */
function giveToHuman(sql: Sql, issue: number, run: number): void {
  const outcome = "refined-interactive";
  sql.exec(
    "UPDATE plan_issues SET mode_add = ? WHERE issue = ?",
    encodeAdding(refinedLabels(outcome)),
    issue,
  );
  handBack(sql, issue, { run, outcome });
}

/** 調査に回す頼みを、今の姿と上限で見直す。人に渡す書き込みの前に呼び、調査に回す間は、その控えを消しておく */
function settleResearchAsk(
  sql: Sql,
  { issue, research_ask: asked, auto_researched: done }: IssueRow,
  seen: Pick<Observed, "open" | "pull" | "labels">,
  line: AutoLine,
): void {
  if (asked === null) return;
  const next = researchAskOf(seen, { line, done: done !== null });
  if (next === "research") {
    sql.exec(
      "UPDATE plan_issues SET mode_add = NULL, note_run = NULL, handed_back = NULL WHERE issue = ?",
      issue,
    );
    return;
  }
  setResearchAsk(sql, issue, null);
  if (next === "human") giveToHuman(sql, issue, asked);
}

/**
 * 調査に回す頼みを見直し（settleResearchAsk）、整えの回が実装に回した Issue の、確定した見立て（確定の後に人が替えたラベルも含む）が自動で進める上限（lineNow）の外なら、人に渡した終わり方に
 * 書き替える。next:implement を書く前の 1 度だけ見る（後から人が付けた next:implement には従うため）。閉じた Issue には何も
 * 書かないので、渡さない
 */
export function handOver(
  sql: Sql,
  head: IssueRow,
  seen: Pick<
    Observed,
    "open" | "pull" | "labels" | "authorTrust" | "splitOrigin" | "splitRecorded"
  >,
  settings: Pick<PlanSettings, "stage">,
): void {
  const { issue } = head;
  const line = lineNow(sql, head, settings, seen);
  settleResearchAsk(sql, head, seen, line);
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
  sql.exec(
    "UPDATE plan_runs SET end = 'refined-interactive' WHERE issue = ? AND run = ?",
    issue,
    last.run,
  );
  giveToHuman(sql, issue, last.run);
}

/** 前の見直しが送った写し（labels_key）が、next:human か、調査の始まりの合図（いつも next:research を含む）を外すものか */
export function removesSignal(labelsKey: string | null): boolean {
  if (labelsKey === null) return false;
  const { remove } = JSON.parse(labelsKey) as { remove: string[] };
  return remove.includes(LABELS.human) || remove.includes(LABELS.research);
}

/** 頼みから調査を起動したら、ここで控える（後の見直しに任せると、先に調査が終わったとき、回した印が残らない） */
function noteAutoResearch(sql: Sql, issue: number, fired: { job: Job } | undefined): void {
  if (fired?.job !== "research") return;
  sql.exec(
    `UPDATE plan_issues SET auto_researched = research_ask, research_ask = NULL
     WHERE issue = ? AND research_ask IS NOT NULL`,
    issue,
  );
}

/** 今の姿で、next:human の控えと「外し中」の印を進め、自動で始めた調査を控える */
export function noteSignals(
  sql: Sql,
  head: IssueRow,
  labels: Observed["labels"],
  { pending, fired }: { pending: StatusLabel[]; fired: { job: Job } | undefined },
): Pick<Extra, "handed" | "taking"> {
  noteAutoResearch(sql, head.issue, fired);
  const handed = handedNext(head.handed_back, labels, pending);
  if (handed !== head.handed_back) setHanded(sql, head.issue, handed);
  return { handed, taking: noteTaking(sql, head, labels, fired) };
}

/**
 * next:human か next:research を外し終えたら、その控えか印を消す（外した直後に人が付け直しても、整えか調査の回が付けたもの・
 * 外し残りと読まない）
 */
export function signalsWritten(sql: Sql, sync: LabelSync): void {
  if (sync.remove.includes(LABELS.human)) setHanded(sql, sync.issue, null);
  if (sync.remove.includes(LABELS.research)) setTaking(sql, sync.issue, false);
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
