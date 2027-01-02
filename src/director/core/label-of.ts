/**
 * 状態の名前から、オーケストレーターが書くもの（ラベル・人待ちの理由・進め方）を決める。書くのは、今の姿との差分だけ。
 * 人が付けるラベルと合図は読むだけにする。例外は、整えか調査の回が終わったときに 1 度だけ書くもの（refinedLabels と、見立ての確定。flow/core/assessment.ts）と、
 * 整え直し・調べ直しの頼みで外す next:human（askedAgain）。
 */
import { END_DEF, FLOW } from "../../flow/core/flow.ts";
import { LABELS } from "../../flow/core/labels.ts";
import type {
  DoneOutcome,
  Phase,
  StatusLabel,
  WaitKind,
  WrittenLabel,
} from "../../flow/core/types.ts";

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
 * オーケストレーターが書く番のラベル。ほかのラベルは読むだけにする。例外: refine はリファインメントを始めたら外し、合図は 3 つとも、
 * 調査を始めたときと Issue が閉じたときに外す（閉じた Issue は、開き直したら、人が合図を付け直すまで待つ）。整えか調査の回の
 * 終わりに書くラベル（refinedLabels）は番のラベルではないので、ここには入れない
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
 * 整えか調査の回が付けた next:human の控え（plan_issues.handed_back）。値は、まだ外し残りかもしれない合図（LEFTOVERS）を表す。
 * wrote: 整えの回（next:research を外さないので、その外し残りは無い）か、始まりの合図を外し終えた調査の回が付けると決めた・
 * researched: 合図を外し終えていない調査の回が付けると決めた・alone: どちらの合図も無い姿を見た・null: 整えか調査の回が付けたものではない（または、もう外れた）
 */
export type HandedBack = keyof typeof LEFTOVERS | null;

const LEFTOVERS = {
  wrote: [LABELS.refine],
  researched: [LABELS.refine, LABELS.research],
  "research-left": [LABELS.research],
  alone: [],
} as const satisfies Record<string, readonly StatusLabel[]>;

/**
 * 人に渡して終えた回の、控えの始まり。調査の始まりの合図を外し終えていれば（taking でなければ）、付いている next:research は
 * 調査中に人が付け直した頼みなので、外し残りに数えない
 */
export const handedBy = (outcome: DoneOutcome, taking: boolean): HandedBack =>
  outcome === "researched" && taking ? "researched" : "wrote";

/** 外し残りかもしれない合図のうち、一度も外れずに付いているものだけを残した控え */
function seenLeft(handed: keyof typeof LEFTOVERS, labels: readonly string[]): HandedBack {
  const left = LEFTOVERS[handed].filter((l) => labels.includes(l));
  if (left.includes(LABELS.research)) {
    return left.includes(LABELS.refine) ? "researched" : "research-left";
  }
  return left.length > 0 ? "wrote" : "alone";
}

/**
 * 今の姿で控えを進める。合図ごとに無い姿を見るのは、外し残りを、人の新しい頼みと読まないため。next:human が一度でも外れたら
 * null にするのは、その後に付いた next:human が、人が止めたものだから
 */
export function handedNext(
  handed: HandedBack,
  labels: readonly string[],
  pending: readonly StatusLabel[],
): HandedBack {
  if (handed === null) return null;
  if (!labels.includes(LABELS.human)) return pending.includes(LABELS.human) ? handed : null;
  return seenLeft(handed, labels);
}

/** 整えか調査の回が付けた next:human が残ったまま、人が next:refine か next:research を足した（整え直し・調べ直しの頼み） */
export function askedAgain(handed: HandedBack, labels: readonly string[]): boolean {
  if (handed === null || !labels.includes(LABELS.human)) return false;
  const left: readonly string[] = LEFTOVERS[handed];
  return [LABELS.refine, LABELS.research].some((l) => labels.includes(l) && !left.includes(l));
}

/**
 * done（Issue が閉じた）なら書かない（控えも捨てる。閉じた Issue に着手の合図を付けない）。調査中は、整えの終わりの
 * next:implement も捨てる（後から付くと、止まった調査の続きより実装が先に始まる）
 */
export function addingNow(
  phase: Phase,
  adding: readonly StatusLabel[],
  labels: readonly string[],
): StatusLabel[] {
  if (phase === "done") return [];
  const left = addingLeft(adding, labels);
  return phase === "researching" ? left.filter((l) => l !== LABELS.implement) : left;
}

/**
 * 外すラベルを、外す順に並べる（src/dispatch/labels.ts の syncLabels は、1 つずつ並びの順に外し、失敗で止まる）。next:research が
 * 残っていれば、次の見直しが並んだ合図も外し直せるので、最後に外す。addingNow が捨てた next:implement は、前の見直しの
 * 書き込みが後から付くかもしれないので、今の姿に見えなくても外す
 */
export function removingNow(
  phase: Phase,
  pending: readonly StatusLabel[],
  remove: readonly WrittenLabel[],
): WrittenLabel[] {
  const dropped = phase === "researching" ? pending.filter((l) => l === LABELS.implement) : [];
  const all = new Set<WrittenLabel>([...remove, ...dropped]);
  return all.delete(LABELS.research) ? [...all, LABELS.research] : [...all];
}

/** set: 自動で付けるラベルをこれ 1 つにする（null なら全部外す）。also は一緒に外す人の入力。drop: 挙げたラベルだけを外す */
type LabelWant =
  | { kind: "set"; label: StatusLabel | null; also: StatusLabel[] }
  | { kind: "drop"; labels: StatusLabel[] }
  | { kind: "keep" };

/**
 * この仕事のまとまりと AI の回のかかわり。none: このまとまりの回が台帳に無い（人が自分で進めている）・ran: 回がある（作業中に
 * オーケストレーターが state:working を書いた）・merged: AI の回が作った PR がマージされ、Issue が開いたまま・
 * settled-*: 会話で進めた PR の人待ちを解き、会話に戻した（オーケストレーターが付けた、その理由のラベルも外す）
 */
export type Stake = "none" | "ran" | "merged" | `settled-${WaitKind}`;

const DROPS: Readonly<Record<Exclude<Stake, "none">, StatusLabel[]>> = {
  ran: [LABELS.working],
  merged: [LABELS.working, LABELS.implement],
  "settled-answer": [LABELS.working, LABELS.answer],
  "settled-help": [LABELS.working, LABELS.help],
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
function afterRuns(stake: Stake): LabelWant {
  return stake === "none" ? { kind: "keep" } : { kind: "drop", labels: DROPS[stake] };
}

function humanWaitLabel(wait: WaitKind | null, sink: Sink, stake: Stake): LabelWant {
  if (sink.kind === "field" || wait === null) return afterRuns(stake);
  return set(sink.wait[wait], stake === "merged" ? [LABELS.implement] : []);
}

/** 状態だけで決まるもの（人待ちと人が進めているは、理由と回のかかわりで決める） */
const LABEL_OF: Readonly<Record<Exclude<Phase, "human-wait" | "human-driven">, LabelWant>> = {
  "refine-wait": set(null),
  refining: set(LABELS.working, [LABELS.refine]),
  "research-wait": set(null),
  researching: set(LABELS.working),
  "implement-wait": set(null),
  implementing: set(LABELS.working),
  "review-wait": set(LABELS.working),
  "approve-wait": set(LABELS.working),
  "fix-wait": set(LABELS.working),
  fixing: set(LABELS.working),
  done: set(null, [LABELS.refine, LABELS.research, LABELS.implement, LABELS.human]),
};

/** 調査を始めたら外す合図 */
const RESEARCH_TAKES: readonly StatusLabel[] = [LABELS.refine, LABELS.implement, LABELS.research];

/**
 * 調査の始まりの合図を「外し中」か（plan_issues.research_taking）。調査の回を起動した見直し（fired）で立て、next:research の無い
 * 姿を見たら下ろす。ラベルの有無だけで決めると、外した後に人が付け直した合図まで外すため
 */
export function takingNext(taking: boolean, labels: readonly string[], fired: boolean): boolean {
  return (taking || fired) && labels.includes(LABELS.research);
}

/**
 * 外し中に外す合図。並んだ合図も外すのは、残すと、調査が blocked で止まって人が答えた後に、整えか実装が先に始まるため。
 * 外し終える前に回が終わっても、外し中の間は外し直す
 */
export function takenNow(taking: boolean, labels: readonly string[]): StatusLabel[] {
  return taking ? RESEARCH_TAKES.filter((l) => labels.includes(l)) : [];
}

export function labelOf(
  phase: Phase,
  wait: WaitKind | null,
  sink: Sink = LABEL_SINK,
  stake: Stake = "none",
): LabelWant {
  if (phase === "human-wait") return humanWaitLabel(wait, sink, stake);
  return phase === "human-driven" ? afterRuns(stake) : LABEL_OF[phase];
}

export type Write =
  | { type: "labels"; issue: number; add: StatusLabel[]; remove: string[] }
  | { type: "field"; issue: number; field: string; value: string | null };

type Current = {
  issue: number;
  labels: readonly string[];
  fields: Readonly<Record<string, string | number | null>>;
};

type Want = {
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

type FieldSink = Extract<Sink, { kind: "field" }>;

/** 書き先がラベルなら、進め方も同じ 1 つの書き込みに合わせる */
function labelWrites(want: Want, current: Current, sink: Sink): Write[] {
  const diff = labelDiff(labelOf(want.phase, want.wait, sink, want.stake), current.labels);
  if (sink.kind === "labels" && want.mode !== null) {
    const label = sink.mode[want.mode];
    if (!current.labels.includes(label)) diff.add.push(label);
  }
  if (diff.add.length === 0 && diff.remove.length === 0) return [];
  return [{ type: "labels", issue: current.issue, ...diff }];
}

/** 人待ちの理由は、人待ちの間は理由を書き、出たら消す（人が進めている・人待ちで理由が無いときは触らない） */
function waitFieldWrites(want: Want, current: Current, { wait }: FieldSink): Write[] {
  if (want.phase === "human-driven") return [];
  const waiting = want.phase === "human-wait";
  if (waiting && want.wait === null) return [];
  const value = waiting && want.wait !== null ? wait.values[want.wait] : null;
  if ((current.fields[wait.field] ?? null) === value) return [];
  return [{ type: "field", issue: current.issue, field: wait.field, value }];
}

function modeFieldWrites(want: Want, current: Current, { mode }: FieldSink): Write[] {
  if (want.mode === null) return [];
  const value = mode.values[want.mode];
  if (current.fields[mode.field] === value) return [];
  return [{ type: "field", issue: current.issue, field: mode.field, value }];
}

/** 望むものと今の姿の差分を、書くことにする */
export function writesOf(want: Want, current: Current, sink: Sink = LABEL_SINK): Write[] {
  const labels = labelWrites(want, current, sink);
  if (sink.kind === "labels") return labels;
  return [
    ...labels,
    ...waitFieldWrites(want, current, sink),
    ...modeFieldWrites(want, current, sink),
  ];
}
