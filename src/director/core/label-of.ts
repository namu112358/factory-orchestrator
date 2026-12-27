/**
 * 状態の名前から、オーケストレーターが書くもの（ラベル・Issue のステータス・人待ちの理由・進め方）を決める。書くのは、今の姿との差分だけ。
 * 人が付けるラベルと合図は読むだけにする。例外は、整えの回が終わったときに 1 度だけ書くもの（refinedLabels と、見立ての確定。flow/core/assessment.ts）と、
 * 整え直しの頼みで外す next:human（askedAgain）。
 */
import { END_DEF, FLOW } from "../../flow/core/flow.ts";
import { LABELS } from "../../flow/core/labels.ts";
import type { DoneOutcome, Phase, StatusLabel, WaitKind } from "../../flow/core/types.ts";
import type { IssueStatus, StatusCategory } from "../../github/core/observe.ts";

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
  mode: { auto: LABELS.implement, human: LABELS.human },
};

/**
 * オーケストレーターが書く番のラベル。ほかのラベルは読むだけにする。例外: refine はリファインメントを始めたら外し、合図は Issue が閉じたら
 * 外す（開き直したら、人が合図を付け直すまで待つ）。整えの回の終わりに書くラベル（refinedLabels）は番のラベルではないので、
 * ここには入れない
 */
export const OWN_LABELS: readonly string[] = [LABELS.working, LABELS.answer, LABELS.help];

/**
 * 自動で 1 度だけ付けるラベル（flow.json の ends の adds）。進め方は、整えの回がリスクと難易度で決める（docs/jobs/refine.md）
 */
export function refinedLabels(outcome: DoneOutcome): StatusLabel[] {
  return [...END_DEF[outcome].adds];
}

const ADDABLE: ReadonlySet<string> = new Set(FLOW.ends.flatMap((e) => e.adds));

/** 前の名前の控え。配りの前に書かれ、まだ写していない控えを、新しい名前で書く（status:ready は next:* に含まれる） */
const RENAMED: Readonly<Record<string, StatusLabel>> = {
  "implement:auto": LABELS.implement,
  "implement:interactive": LABELS.human,
};

/**
 * 控え（オーケストレーターの SQLite の plan_issues.mode_add。`,` でつなぐ）を読む
 */
export function parseAdding(text: string | null): StatusLabel[] {
  if (text === null) return [];
  const out: StatusLabel[] = [];
  for (const raw of text.split(",").map((s) => s.trim())) {
    const name = RENAMED[raw] ?? raw;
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

/**
 * 整えの回が付けた next:human の控え（plan_issues.handed_back）。wrote: 付けると決めた・alone: next:refine の無い姿で
 * 付いているのを見た・null: 整えの回が付けたものではない（または、もう外れた）
 */
export type HandedBack = "wrote" | "alone" | null;

/**
 * 今の姿で控えを進める。alone を経るのは、next:refine の外し残りを、人の新しい頼みと読まないため。一度でも外れたら null に
 * するのは、その後に付いた next:human が、人が止めたものだから
 */
export function handedNext(
  handed: HandedBack,
  labels: readonly string[],
  pending: readonly StatusLabel[],
): HandedBack {
  if (handed === null) return null;
  if (!labels.includes(LABELS.human)) return pending.includes(LABELS.human) ? handed : null;
  return labels.includes(LABELS.refine) ? handed : "alone";
}

/** 整えの回が付けた next:human が残ったまま、人が next:refine を足した（整え直しの頼み） */
export const askedAgain = (handed: HandedBack, labels: readonly string[]): boolean =>
  handed === "alone" && labels.includes(LABELS.human) && labels.includes(LABELS.refine);

/** done（Issue が閉じた）なら書かない（控えも捨てる。閉じた Issue に着手の合図を付けない） */
export function addingNow(
  phase: Phase,
  adding: readonly StatusLabel[],
  labels: readonly string[],
): StatusLabel[] {
  return phase === "done" ? [] : addingLeft(adding, labels);
}

/** set: 自動で付けるラベルをこれ 1 つにする（null なら全部外す）。also は一緒に外す人の入力。drop: 挙げたラベルだけを外す */
export type LabelWant =
  | { kind: "set"; label: StatusLabel | null; also: StatusLabel[] }
  | { kind: "drop"; labels: StatusLabel[] }
  | { kind: "keep" };

/**
 * この仕事のまとまりと AI の回のかかわり。none: このまとまりの回が台帳に無い（人が自分で進めている）・ran: 回がある（作業中に
 * オーケストレーターが state:working を書いた）・merged: AI の回が作った PR がマージされ、Issue が開いたまま・
 * settled: 会話で進めた PR の衝突が解け、会話に戻した（人待ちのラベルも外す）
 */
export type Stake = "none" | "ran" | "merged" | "settled";

const DROPS: Readonly<Record<Exclude<Stake, "none">, StatusLabel[]>> = {
  ran: [LABELS.working],
  merged: [LABELS.working, LABELS.implement],
  settled: [LABELS.working, LABELS.answer, LABELS.help],
};

const set = (label: StatusLabel | null, also: StatusLabel[] = []): LabelWant => ({
  kind: "set",
  label,
  also,
});

/**
 * 理由のラベルを書かない人待ちと人が進めているは、AI の回があれば、作業中に自動で書いた state:working だけを外す（AI の回が
 * 無ければ、人が付けたものとして触らない）。merged なら着手の合図 next:implement も外す（仕事のまとまりを終える。Issue は閉じない）
 */
export function labelOf(
  phase: Phase,
  wait: WaitKind | null,
  sink: Sink = LABEL_SINK,
  stake: Stake = "none",
): LabelWant {
  const afterRuns = (): LabelWant =>
    stake === "none" ? { kind: "keep" } : { kind: "drop", labels: DROPS[stake] };
  switch (phase) {
    case "refine-wait":
    case "implement-wait": {
      return set(null);
    }
    case "refining": {
      return set(LABELS.working, [LABELS.refine]);
    }
    case "implementing":
    case "review-wait":
    case "approve-wait":
    case "fix-wait":
    case "fixing": {
      return set(LABELS.working);
    }
    case "human-wait": {
      return sink.kind === "labels" && wait !== null
        ? set(sink.wait[wait], stake === "merged" ? [LABELS.implement] : [])
        : afterRuns();
    }
    case "human-driven": {
      return afterRuns();
    }
    case "done": {
      return set(null, [LABELS.refine, LABELS.implement, LABELS.human]);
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
