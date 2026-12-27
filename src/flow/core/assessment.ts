/**
 * リファインメントの回が `/done` で返す見立て（危険度・手間・優先度）。オーケストレーターが 1 度だけラベルに書いて確定し、
 * 人が `next:refine` で整え直しを頼むまで変えない（頼まれたら、その回の見立てで確定し直す）。
 * 値はラベルの名前そのもので、一覧は flow.json の triage から引く。
 */
import { FLOW } from "./flow.ts";
import type { AssessLabel, DoneOutcome, TriageKind } from "./types.ts";

const ASSESSED_KINDS = ["risk", "effort", "priority"] as const satisfies readonly TriageKind[];
type AssessedKind = (typeof ASSESSED_KINDS)[number];

export type Assessment = Readonly<Record<AssessedKind, AssessLabel>>;

/** 人だけが付ける優先度。回からは受けず、付いていれば優先度のラベルに触らない */
export const HUMAN_PRIORITY = "priority:p0";

const namesOf = (kind: AssessedKind): AssessLabel[] =>
  FLOW.triage.filter((t) => t.kind === kind).map((t) => t.name as AssessLabel);

/** 回が返してよい値 */
export const ASSESSABLE: Readonly<Record<AssessedKind, readonly AssessLabel[]>> = {
  risk: namesOf("risk"),
  effort: namesOf("effort"),
  priority: namesOf("priority").filter((name) => name !== HUMAN_PRIORITY),
};

/** オーケストレーターが付ける・外すことのある見立てのラベル。`priority:p0` は入れない（付けも外しもしない） */
export const ASSESS_LABELS: readonly AssessLabel[] = ASSESSED_KINDS.flatMap(
  (kind) => ASSESSABLE[kind],
);

const isAssessLabel = (name: string): name is AssessLabel =>
  (ASSESS_LABELS as readonly string[]).includes(name);

const heavier = (kind: "risk" | "effort", a: AssessLabel, b: AssessLabel): AssessLabel => {
  const rank = (name: AssessLabel): number =>
    FLOW.triage.find((t) => t.kind === kind && t.name === name)?.rank ?? -1;
  return rank(b) > rank(a) ? b : a;
};

/** 危険度と手間は重いほう。優先度は重さでなく順番なので、リファインメントのまま */
export const heavierOf = (refined: Assessment, opinion: Assessment): Assessment => ({
  risk: heavier("risk", refined.risk, opinion.risk),
  effort: heavier("effort", refined.effort, opinion.effort),
  priority: refined.priority,
});

export const sameAssessment = (a: Assessment, b: Assessment): boolean =>
  encodeAssessment(a) === encodeAssessment(b);

/** 見立てが要る終わり方か */
export const needsAssessment = (outcome: DoneOutcome): boolean =>
  outcome === "refined" || outcome === "refined-interactive";

/** 控え（オーケストレーターの SQLite の plan_issues.assess_labels） */
export const encodeAssessment = (a: Assessment): string =>
  ASSESSED_KINDS.map((kind) => a[kind]).join(",");

export type AssessDiff = { add: AssessLabel[]; remove: AssessLabel[] };

/** 控えの見立てに、種類ごとに 1 つにそろえる差分。`priority:p0` が付いていれば、優先度には触らない */
export function assessDiff(pending: string | null, labels: readonly string[]): AssessDiff {
  const wanted = new Set<string>((pending ?? "").split(","));
  const diff: AssessDiff = { add: [], remove: [] };
  for (const kind of ASSESSED_KINDS) {
    const want = ASSESSABLE[kind].find((name) => wanted.has(name));
    if (want === undefined || (kind === "priority" && labels.includes(HUMAN_PRIORITY))) continue;
    if (!labels.includes(want)) diff.add.push(want);
    diff.remove.push(...ASSESSABLE[kind].filter((name) => name !== want && labels.includes(name)));
  }
  return diff;
}

/** 差分を書き終えた後のラベル（書き終える前の見直しでも、確定した見立てで並びなどを決めるため） */
export const assessedLabels = (labels: readonly string[], diff: AssessDiff): string[] => [
  ...labels.filter((name) => !(diff.remove as readonly string[]).includes(name)),
  ...diff.add,
];

/** 見立てのラベルを書いた写しか（書くのは確定のときの 1 度だけなので、含んでいれば確定を書いたもの） */
export const wroteAssessment = (names: readonly string[]): boolean => names.some(isAssessLabel);
