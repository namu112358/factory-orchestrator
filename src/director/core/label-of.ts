import type { DoneOutcome } from "../../dispatch/core/run.ts";
/**
 * 状態の名前から、係が書くもの（ラベル・Issue のステータス・人待ちの理由・進め方）を決める。書くのは、今の姿との差分だけ。
 * 人が付けるラベルと合図は読むだけにする。例外は、整えの回が終わったときに 1 度だけ書くもの（refinedLabels）。
 */
import { END_DEF, FLOW } from "../../flow/core/flow.ts";
import { LABELS } from "../../flow/core/labels.ts";
import type { StatusLabel } from "../../flow/core/types.ts";
import type { IssueStatus, StatusCategory } from "../../github/core/observe.ts";

/** 保存しない（台帳と今の姿から毎回導く）。human-driven は人が進めている（係は何もしない） */
export type Phase =
  | "refine-wait"
  | "refining"
  | "implement-wait"
  | "implementing"
  | "review-wait"
  | "approve-wait"
  | "fix-wait"
  | "fixing"
  | "human-wait"
  | "human-driven"
  | "done";

export const PHASES: readonly Phase[] = [
  "refine-wait",
  "refining",
  "implement-wait",
  "implementing",
  "review-wait",
  "approve-wait",
  "fix-wait",
  "fixing",
  "human-wait",
  "human-driven",
  "done",
];

export type WaitKind = "answer" | "help";

/** 進め方。human は人と対話するセッションで進める */
type Mode = "auto" | "human";

/**
 * 人待ちの理由と進め方の書き先（field は単一選択のフィールド）。替えるのはこの表だけで、plan は値（WaitKind・Mode）を
 * 出すだけにする
 */
export type Sink =
  | {
      kind: "labels";
      wait: Readonly<Record<WaitKind, StatusLabel>>;
      mode: Readonly<Record<Mode, StatusLabel>>;
    }
  | {
      kind: "field";
      wait: { field: string; values: Readonly<Record<WaitKind, string>> };
      mode: { field: string; values: Readonly<Record<Mode, string>> };
    };

export const LABEL_SINK: Sink = {
  kind: "labels",
  wait: { answer: LABELS.answer, help: LABELS.help },
  mode: { auto: LABELS.auto, human: LABELS.interactive },
};

/**
 * 係が書く番のラベル。ほかのラベルは読むだけにする。例外: refine はリファインメントを始めたら外し、合図は Issue が閉じたら
 * 外す（開き直したら、人が合図を付け直すまで待つ）。整えの回の終わりに書くラベル（refinedLabels）は番のラベルではないので、
 * ここには入れない
 */
export const OWN_LABELS: readonly string[] = [LABELS.inProgress, LABELS.answer, LABELS.help];

/**
 * 係が 1 度だけ書くラベル（flow.json の ends の adds）。status:ready は Issue の状態（整った）で、だれかの許可の印ではない。
 * 進め方は、整えの回がリスクと難易度で決める（docs/jobs/refine.md）
 */
export function refinedLabels(outcome: DoneOutcome): StatusLabel[] {
  return [...END_DEF[outcome].adds];
}

const ADDABLE: ReadonlySet<string> = new Set(FLOW.ends.flatMap((e) => e.adds));

/**
 * 控え（指揮の SQLite の plan_issues.mode_add。`,` でつなぐ）を読む。前の版が書いた 1 つだけの値（implement:auto）も読める
 */
export function parseAdding(text: string | null): StatusLabel[] {
  if (text === null) return [];
  const out: StatusLabel[] = [];
  for (const name of text.split(",").map((s) => s.trim())) {
    if (ADDABLE.has(name) && !out.includes(name as StatusLabel)) out.push(name as StatusLabel);
  }
  return out;
}

export function encodeAdding(labels: readonly StatusLabel[]): string | null {
  return labels.length === 0 ? null : labels.join(",");
}

/** 除いたものは控えから消すので、書いた後に人が外しても、付け直さない */
export function addingLeft(adding: readonly StatusLabel[], done: readonly string[]): StatusLabel[] {
  return adding.filter((l) => !done.includes(l));
}

/** done（Issue が閉じた）なら書かない（控えも捨てる。閉じた Issue に着手の合図を付けない） */
export function addingNow(
  phase: Phase,
  adding: readonly StatusLabel[],
  labels: readonly string[],
): StatusLabel[] {
  return phase === "done" ? [] : addingLeft(adding, labels);
}

/** set: 係のラベルをこれ 1 つにする（null なら全部外す）。also は一緒に外す人の入力。drop: 挙げたラベルだけを外す */
export type LabelWant =
  | { kind: "set"; label: StatusLabel | null; also: StatusLabel[] }
  | { kind: "drop"; labels: StatusLabel[] }
  | { kind: "keep" };

/**
 * この仕事のまとまりと係の回のかかわり。none: このまとまりの回が台帳に無い（人が自分で進めている）・ran: 回がある（作業中に
 * 係が status:in-progress を書いた）・merged: 係の回が作った PR がマージされ、Issue が開いたまま
 */
export type Stake = "none" | "ran" | "merged";

const set = (label: StatusLabel | null, also: StatusLabel[] = []): LabelWant => ({
  kind: "set",
  label,
  also,
});

/**
 * 理由のラベルを書かない人待ちと人が進めているは、係の回があれば、係が作業中に書いた status:in-progress だけを外す（係の回が
 * 無ければ、人が付けたものとして触らない）。merged なら着手の合図 status:ready も外す（仕事のまとまりを終える。Issue は閉じない）
 */
export function labelOf(
  phase: Phase,
  wait: WaitKind | null,
  sink: Sink = LABEL_SINK,
  stake: Stake = "none",
): LabelWant {
  const afterRuns = (): LabelWant =>
    stake === "merged"
      ? { kind: "drop", labels: [LABELS.inProgress, LABELS.ready] }
      : stake === "ran"
        ? { kind: "drop", labels: [LABELS.inProgress] }
        : { kind: "keep" };
  switch (phase) {
    case "refine-wait":
    case "implement-wait": {
      return set(null);
    }
    case "refining": {
      return set(LABELS.inProgress, [LABELS.refine]);
    }
    case "implementing":
    case "review-wait":
    case "approve-wait":
    case "fix-wait":
    case "fixing": {
      return set(LABELS.inProgress);
    }
    case "human-wait": {
      return sink.kind === "labels" && wait !== null
        ? set(sink.wait[wait], stake === "merged" ? [LABELS.ready] : [])
        : afterRuns();
    }
    case "human-driven": {
      return afterRuns();
    }
    case "done": {
      return set(null, [LABELS.ready, LABELS.refine, LABELS.auto, LABELS.interactive]);
    }
  }
}

/** null は書かない */
export type StatusWant = { category: StatusCategory; name: string } | null;

/** PATCH の status に渡す名前。In progress と In review は同じ started なので、分類と名前の両方で比べる */
export type StatusNames = Readonly<{
  backlog: string;
  planned: string;
  started: string;
  review: string;
}>;

/** GitHub の既定の名前 */
export const DEFAULT_STATUS_NAMES: StatusNames = {
  backlog: "Backlog",
  planned: "Todo",
  started: "In progress",
  review: "In review",
};

/** 終わり（閉じたときに GitHub が付ける）・人が進めている（人が動かす）・人待ち（動かさない）は書かない */
export function statusOf(phase: Phase, names: StatusNames = DEFAULT_STATUS_NAMES): StatusWant {
  switch (phase) {
    case "refine-wait":
    case "refining": {
      return { category: "backlog", name: names.backlog };
    }
    case "implement-wait": {
      return { category: "planned", name: names.planned };
    }
    case "implementing":
    case "fix-wait":
    case "fixing": {
      return { category: "started", name: names.started };
    }
    case "review-wait":
    case "approve-wait": {
      // In review の分類は started（In progress と同じ）。名前でも比べるので、In progress から In review へ動かす
      return { category: "started", name: names.review };
    }
    case "human-wait":
    case "human-driven":
    case "done": {
      return null;
    }
  }
}

export type Write =
  | { type: "labels"; issue: number; add: StatusLabel[]; remove: string[] }
  | { type: "status"; issue: number; name: string; category: StatusCategory }
  | { type: "field"; issue: number; field: string; value: string | null };

export type Current = {
  issue: number;
  labels: readonly string[];
  status: IssueStatus | null;
  fields: Readonly<Record<string, string | number | null>>;
};

export type Want = {
  phase: Phase;
  wait: WaitKind | null;
  /** 書き足す進め方（リファインメントの完了のときだけ） */
  mode: Mode | null;
  stake?: Stake;
};

/** 外すものは今付いている名前のまま */
export function labelDiff(
  want: LabelWant,
  labels: readonly string[],
): { add: StatusLabel[]; remove: string[] } {
  if (want.kind === "keep") return { add: [], remove: [] };
  if (want.kind === "drop") {
    const drop = new Set<string>(want.labels);
    return { add: [], remove: labels.filter((l) => drop.has(l)) };
  }
  const managed = new Set<string>([...OWN_LABELS, ...want.also]);
  const remove = labels.filter((l) => managed.has(l) && l !== want.label);
  const add = want.label !== null && !labels.includes(want.label) ? [want.label] : [];
  return { add, remove };
}

/** 望むものと今の姿の差分を、書くことにする。ステータスは、人が手で動かしても戻す */
export function writesOf(
  want: Want,
  current: Current,
  sink: Sink = LABEL_SINK,
  names: StatusNames = DEFAULT_STATUS_NAMES,
): Write[] {
  const writes: Write[] = [];
  const diff = labelDiff(labelOf(want.phase, want.wait, sink, want.stake), current.labels);
  if (sink.kind === "labels" && want.mode !== null) {
    const label = sink.mode[want.mode];
    if (!current.labels.includes(label)) diff.add.push(label);
  }
  if (diff.add.length > 0 || diff.remove.length > 0) {
    writes.push({ type: "labels", issue: current.issue, ...diff });
  }
  const status = statusOf(want.phase, names);
  if (
    status !== null &&
    (current.status?.category !== status.category || current.status.name !== status.name)
  ) {
    writes.push({ type: "status", issue: current.issue, ...status });
  }
  if (sink.kind === "field") {
    // 人待ちの理由は、人待ちの間は理由を書き、出たら消す（人が進めている・人待ちで理由が無いときは触らない）
    const keep =
      want.phase === "human-driven" || (want.phase === "human-wait" && want.wait === null);
    const waitValue =
      want.phase === "human-wait" && want.wait !== null ? sink.wait.values[want.wait] : null;
    if (!keep && (current.fields[sink.wait.field] ?? null) !== waitValue) {
      writes.push({
        type: "field",
        issue: current.issue,
        field: sink.wait.field,
        value: waitValue,
      });
    }
    if (want.mode !== null && current.fields[sink.mode.field] !== sink.mode.values[want.mode]) {
      writes.push({
        type: "field",
        issue: current.issue,
        field: sink.mode.field,
        value: sink.mode.values[want.mode],
      });
    }
  }
  return writes;
}
