/**
 * 状態の名前から、係が書くもの（ラベル・Issue のステータス・人待ちの理由・進め方）を決める（Issue #133 の試作）。
 * 書くのは、今の姿との差分だけ。人が付けるラベル（refine）と合図は読むだけにする。整えの回が終わったときだけ、
 * 整った（status:ready）と、整えの回が決めた進め方（implement:*）を 1 度だけ書く（refinedLabels。Issue #353）。
 */
import { LABELS } from "./labels.ts";
import type { IssueStatus, StatusCategory } from "./observe.ts";
import type { DoneOutcome } from "./run.ts";
import type { StatusLabel } from "./types.ts";

/**
 * 状態の名前（保存しない。台帳と今の姿から毎回導く）。
 * refine-wait: リファインメントの待ち・refining: リファインメント中・implement-wait: 実装の待ち・implementing: 実装中・
 * review-wait: レビュー待ち・approve-wait: Approve 待ち・fix-wait: 直しの待ち・fixing: 直し中・
 * human-wait: 人待ち（理由つき）・human-driven: 人が進めている（係は何もしない）・done: 終わり
 */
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

/** 人待ちの理由（書き先に出す値）。answer: 答え待ち・help: 助け待ち */
export type WaitKind = "answer" | "help";

/** 進め方（書き先に出す値）。auto: 係（Routine）が進める・human: 人と対話するセッションで進める */
export type Mode = "auto" | "human";

/**
 * 人待ちの理由と進め方の書き先（1 つの対応表）。labels: ラベルに書く（今の形）・field: 単一選択のフィールドに書く。
 * 替えるのはこの表だけで、plan は値（WaitKind・Mode）を出すだけにする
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

/** この Issue の書き先: ラベル（needs:answer・needs:help と implement:auto・implement:interactive） */
export const LABEL_SINK: Sink = {
  kind: "labels",
  wait: { answer: LABELS.answer, help: LABELS.help },
  mode: { auto: LABELS.auto, human: LABELS.interactive },
};

/**
 * 係が書く番のラベル（係の出力）。status:in-progress と needs:* だけ。
 * そのほか（status:ready・refine・implement:auto・implement:interactive）は、係は読むだけにする。例外は 3 つ:
 * refine は、リファインメントを始めたら係が外す（頼みを受け取った印）。status:ready・refine・implement:auto・
 * implement:interactive は、Issue が閉じたら外す（仕事のまとまりの終わり。開き直したら、人が合図を付け直すまで待つ。Issue #155）。
 * 整えの回が終わったら、status:ready と進め方を 1 度だけ書く（refinedLabels。番のラベルではないので、ここには入れない）
 */
export const OWN_LABELS: readonly string[] = [LABELS.inProgress, LABELS.answer, LABELS.help];

/**
 * 整えの回の終わり方から、係が 1 度だけ書くラベル（Issue #353）。status:ready は Issue の状態（整った・着手してよい条件を
 * 満たした）で、だれかの許可の印ではない。進め方は、整えの回がリスクと難易度で決める（docs/jobs/refine.md）。
 * refined: 整ったと、AI の実装（implement:auto）・refined-interactive: 整ったと、人の対話のセッション（implement:interactive）。
 * ほかの終わり方は書かない
 */
export function refinedLabels(outcome: DoneOutcome): StatusLabel[] {
  if (outcome === "refined") return [LABELS.ready, LABELS.auto];
  if (outcome === "refined-interactive") return [LABELS.ready, LABELS.interactive];
  return [];
}

/** 1 度だけ書けるラベル（refinedLabels が返しうるもの） */
const ADDABLE: ReadonlySet<string> = new Set([LABELS.ready, LABELS.auto, LABELS.interactive]);

/**
 * 1 度だけ書くラベルの控え（指揮の SQLite の plan_issues.mode_add。`,` でつなぐ）を読む。前の版が書いた 1 つだけの値
 * （implement:auto）も、そのまま読める。書けるラベルでない名前と、重なりは捨てる
 */
export function parseAdding(text: string | null): StatusLabel[] {
  if (text === null) return [];
  const out: StatusLabel[] = [];
  for (const name of text.split(",").map((s) => s.trim())) {
    if (ADDABLE.has(name) && !out.includes(name as StatusLabel)) out.push(name as StatusLabel);
  }
  return out;
}

/** 控えに書く形（parseAdding で読める）。書くものが残っていなければ null */
export function encodeAdding(labels: readonly StatusLabel[]): string | null {
  return labels.length === 0 ? null : labels.join(",");
}

/**
 * 控えのうち、まだ書くもの（done に挙げたラベルを除く）。今の姿にあるもの・書き終えたものを除くのに使う。
 * 除いたものは控えから消すので、書いた後に人が外しても、付け直さない
 */
export function addingLeft(adding: readonly StatusLabel[], done: readonly string[]): StatusLabel[] {
  return adding.filter((l) => !done.includes(l));
}

/**
 * この見直しで書く、1 度だけのラベル（控えのうち、今の姿に無いもの）。仕事のまとまりが終わった（done。Issue が閉じた）なら
 * 書かない（控えも捨てる。閉じた Issue に着手の合図を付けない）
 */
export function addingNow(
  phase: Phase,
  adding: readonly StatusLabel[],
  labels: readonly string[],
): StatusLabel[] {
  return phase === "done" ? [] : addingLeft(adding, labels);
}

/**
 * 番のラベルとして係が望むもの。set: 係のラベルをこれ 1 つにする（null なら係のラベルを全部外す）。also: 一緒に外す人の入力・
 * drop: 挙げたラベルだけを外す（ほかの係のラベルと人の入力には触らない）・keep: 触らない
 */
export type LabelWant =
  | { kind: "set"; label: StatusLabel | null; also: StatusLabel[] }
  | { kind: "drop"; labels: StatusLabel[] }
  | { kind: "keep" };

/**
 * この仕事のまとまりと係の回のかかわり（Issue #147）。none: 台帳に、このまとまりの回が無い（人が自分で進めている）・
 * ran: 台帳に、このまとまりの回がある（作業中に係が status:in-progress を書いた）・merged: 係の回が作った PR がマージされ、
 * Issue が開いたまま（仕事のまとまりを終える）
 */
export type Stake = "none" | "ran" | "merged";

const set = (label: StatusLabel | null, also: StatusLabel[] = []): LabelWant => ({
  kind: "set",
  label,
  also,
});

/**
 * 状態の名前から、番のラベルを決める（labelOf）。人待ちは、書き先がラベルのときだけ理由のラベル（理由が無ければ触らない）。
 * 書き先がフィールドのときの人待ちは、番のラベルに触らない（理由はフィールドに書く）。
 * ただし、理由のラベルを書かない人待ちと人が進めているは、このまとまりに係の回があれば（stake が none でない）、係が作業中に
 * 書いた status:in-progress を外す（Issue #147）。係の回の PR がマージされて Issue が開いたまま（merged）なら、
 * 着手の合図 status:ready も外す（仕事のまとまりを終える。Issue は閉じない）。係の回が無ければ、人が付けたものとして触らない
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
    case "implement-wait":
      return set(null);
    case "refining":
      return set(LABELS.inProgress, [LABELS.refine]);
    case "implementing":
    case "review-wait":
    case "approve-wait":
    case "fix-wait":
    case "fixing":
      return set(LABELS.inProgress);
    case "human-wait":
      // 係の回の PR がマージされて Issue が開いたままの人待ち（merged）は、着手の合図 status:ready も一緒に外す（Issue #310）
      return sink.kind === "labels" && wait !== null
        ? set(sink.wait[wait], stake === "merged" ? [LABELS.ready] : [])
        : afterRuns();
    case "human-driven":
      return afterRuns();
    case "done":
      return set(null, [LABELS.ready, LABELS.refine, LABELS.auto, LABELS.interactive]);
  }
}

/** 係が書くステータス（分類と、書くときの名前）。null は書かない */
export type StatusWant = { category: StatusCategory; name: string } | null;

/** ステータスの名前（書くときに PATCH の status に渡す。分類と名前の両方で比べる。In progress と In review は同じ started） */
export type StatusNames = Readonly<{
  backlog: string;
  planned: string;
  started: string;
  review: string;
}>;

/** 既定のステータスの名前（GitHub の既定の名前） */
export const DEFAULT_STATUS_NAMES: StatusNames = {
  backlog: "Backlog",
  planned: "Todo",
  started: "In progress",
  review: "In review",
};

/**
 * 状態の名前から、Issue のステータスを決める（statusOf）。
 * リファインメントの待ち・リファインメント中 → Backlog・実装の待ち → Todo・実装中・直しの待ち・直し中 → In progress・
 * レビュー待ち・Approve 待ち → In review。終わり（閉じたときに GitHub が付ける）・人が進めている（人が動かす）・
 * 人待ち（ステータスを動かさない）は書かない
 */
export function statusOf(phase: Phase, names: StatusNames = DEFAULT_STATUS_NAMES): StatusWant {
  switch (phase) {
    case "refine-wait":
    case "refining":
      return { category: "backlog", name: names.backlog };
    case "implement-wait":
      return { category: "planned", name: names.planned };
    case "implementing":
    case "fix-wait":
    case "fixing":
      return { category: "started", name: names.started };
    case "review-wait":
    case "approve-wait":
      // In review の分類は started（In progress と同じ）。名前でも比べるので、In progress から In review へ動かす
      return { category: "started", name: names.review };
    case "human-wait":
    case "human-driven":
    case "done":
      return null;
  }
}

/** 係が GitHub に書くこと（差分だけ） */
export type Write =
  | { type: "labels"; issue: number; add: StatusLabel[]; remove: string[] }
  | { type: "status"; issue: number; name: string; category: StatusCategory }
  | { type: "field"; issue: number; field: string; value: string | null };

/** 書くかを決めるのに要る今の姿 */
export type Current = {
  issue: number;
  labels: readonly string[];
  status: IssueStatus | null;
  fields: Readonly<Record<string, string | number | null>>;
};

/** 係が望むもの（plan が決める） */
export type Want = {
  phase: Phase;
  wait: WaitKind | null;
  /** 書き足す進め方（リファインメントの完了。無ければ null） */
  mode: Mode | null;
  /** この仕事のまとまりと係の回のかかわり（無ければ none。labelOf） */
  stake?: Stake;
};

/** 番のラベルの差分（付けるもの・外すもの。外すものは今付いている名前のまま） */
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

/**
 * 望むものと今の姿の差分を、書くことにする。ラベル（番のラベルと、書き先がラベルなら進め方）・ステータス（分類か名前が違うとき。人が手で動かしたら戻す）・
 * フィールド（書き先がフィールドなら、人待ちの理由と進め方）。差分が無ければ空
 */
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
