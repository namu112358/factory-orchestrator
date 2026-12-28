/**
 * Issue の見立て（優先度・危険度・手間のラベル）から決めること。ラベルの名前と順は flow.json の triage、危険度と手間の線
 * （自動の範囲と、並びの順で重さを分ける上限）は flow.json の scope。
 *
 * 自動のリファインメントは、実装しない種類（exclude）・人待ち・人が進める Issue のほかを、見立てによらず拾う。見立ては、拾うかではなく、
 * どちらの枠で数えるか（refineLaneOf）と並びの順（queueRank）を決める。範囲の外のものは、リファインメントの手順
 * （docs/jobs/refine.md）が質問・分割の案（blocked）か人の番（refined-interactive）に倒す。
 * 書いた人を信頼できない Issue も拾わない（ラベルでは分からないので、オーケストレーターが書いた人を確かめる。director/core/next-work.ts の autoSkipOf）。
 */
import { HUMAN_PRIORITY } from "./assessment.ts";
import { FLOW, type ScopeLine } from "./flow.ts";
import { humanHeld, LABELS, labelFlags } from "./labels.ts";
import { type RefineLane, type ScopedKind, SCOPED_KINDS, type TriageKind } from "./types.ts";

const maxRank = (kind: TriageKind): number =>
  Math.max(0, ...FLOW.triage.filter((t) => t.kind === kind).map((t) => t.rank ?? 0));

/** scope の線が指すラベルの rank（flowErrors が、実在して kind が合うことを確かめる） */
const lineRank = (line: ScopeLine, kind: ScopedKind): number =>
  FLOW.triage.find((t) => t.name === FLOW.scope[line][kind])!.rank!;

/** 同じ種類が 2 つ付いたら、優先度は急ぐ側、危険度と手間は重い側を採る（自動に回す側へ甘く倒さない） */
const rankOf = (kind: TriageKind, names: readonly string[]): number | null => {
  const ranks = FLOW.triage
    .filter((t) => t.kind === kind && t.rank !== null && names.includes(t.name))
    .map((t) => t.rank!);
  if (ranks.length === 0) return null;
  return kind === "priority" ? Math.min(...ranks) : Math.max(...ranks);
};

export const excluded = (names: readonly string[]): boolean =>
  FLOW.triage.some((t) => t.kind === "exclude" && names.includes(t.name));

/** AI が作った PR に人のレビューを頼むか（危険度が flow.json の review の線以上）。危険度の見立てが無ければ頼まない */
export function needsReview(names: readonly string[]): boolean {
  const line = FLOW.triage.find((t) => t.name === FLOW.review.risk)!.rank!;
  return (rankOf("risk", names) ?? -1) >= line;
}

/** 見立て（危険度・手間）のどちらかが無ければ外 */
const within = (line: ScopeLine, names: readonly string[]): boolean =>
  SCOPED_KINDS.every((kind) => {
    const rank = rankOf(kind, names);
    return rank !== null && rank <= lineRank(line, kind);
  });

/** AI が実装からマージまで進めてよいか */
export const inAutoScope = (names: readonly string[]): boolean => within("auto", names);

/** 実装を「小さい Issue の実装」の起動用 API（軽いモデル）に回してよいか */
export const isSmall = (names: readonly string[]): boolean => within("small", names);

export const refineLaneOf = (names: readonly string[]): RefineLane =>
  inAutoScope(names) ? "scope" : "priority";

/** 見立て（優先度・危険度・手間）が 1 つでも付いたか */
export const assessed = (names: readonly string[]): boolean =>
  (["priority", ...SCOPED_KINDS] as const).some((kind) => rankOf(kind, names) !== null);

/** 整えの回が実装に回しても、人に渡すか。人だけが付ける priority:p0 は、範囲の外でも通す */
export const handsOver = (names: readonly string[]): boolean =>
  !names.includes(HUMAN_PRIORITY) && !inAutoScope(names);

/** 人が持っているか、もう流れに乗っている（next:refine・next:implement は、自動で拾う前に付いた合図） */
function taken(names: readonly string[]): boolean {
  const f = labelFlags(names);
  return [humanHeld(f), f.human, f.refine, f.implement, names.includes(LABELS.working)].some(
    Boolean,
  );
}

export const autoRefinable = (names: readonly string[]): boolean =>
  !excluded(names) && !taken(names);

/** 同じ優先度の中で、危険度と手間の見込みが取る値の数 */
const rankSpan = (): number =>
  lineRank("refine", "risk") + 1 + (lineRank("refine", "effort") + 1) + 1;

/**
 * 待ちの並びの順（小さいほど先）。人が頼んだもの・合図のそろったもの（自動のリファインメントを終えて実装に回ったものも）を、
 * 自動で拾ったリファインメントより先にする。その中は、優先度 → 自動の実装に回りそうな順（危険度と手間の見込みが低い順）。
 * 上限（flow.json の scope.refine）より重い危険度・手間は、上限より 1 つ重い値にまとめる（その先の重さで並びを分けない）。見込みのラベルが無ければ、
 * 真ん中の値として数える。
 * 人だけが付ける priority:p0 は、自動で拾ったものでも、人が頼んだものの先頭に入れる。
 */
export function queueRank(names: readonly string[], autoPicked: boolean): number {
  const priorities = maxRank("priority") + 1;
  const priority = rankOf("priority", names) ?? priorities;
  const weight = (kind: ScopedKind): number => {
    const top = lineRank("refine", kind);
    return Math.min(rankOf(kind, names) ?? Math.ceil(top / 2), top + 1);
  };
  const behind = autoPicked && priority > 0 ? priorities + 1 : 0;
  return (behind + priority) * rankSpan() + weight("risk") + weight("effort");
}

/** 並びの順から分かる、自動で拾ったものか（人が急がせたものは、人が頼んだものと同じ順に入るので、含めない） */
export const autoPickedRank = (rank: number): boolean =>
  rank >= (maxRank("priority") + 2) * rankSpan();

/** 並びの順から分かる、人が急がせた Issue（priority:p0。flow.json の rank 0）か */
export const urgentRank = (rank: number): boolean => rank < rankSpan();

/** 待ちの控え（枠の列・並びの順・使う起動用 API）に残す、見立てから決まるもの */
export const queuedAs = (labels: readonly string[], auto: boolean) => ({
  rank: queueRank(labels, auto),
  lane: refineLaneOf(labels),
  small: isSmall(labels),
  auto,
});
