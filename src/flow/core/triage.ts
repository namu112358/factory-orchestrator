/**
 * Issue の見立て（優先度・危険度・手間のラベル）から決めること。ラベルの名前と順は flow.json の triage、危険度と手間の線
 * （自動の範囲と、自動のリファインメントで拾う上限）は flow.json の scope。
 *
 * 自動のリファインメントは、優先度のラベルがある Issue だけを拾う（人が一度見て優先度を付けたことを、拾ってよい印にする）。
 * 拾う上限より重い危険度・手間（未決の点を AI が決めない）・実装しない種類（exclude）・人待ち・人が進める Issue は拾わない。
 * 中身の判定は、リファインメントの手順（docs/jobs/refine.md）が質問（blocked）か人の番（refined-interactive）に倒す。
 * 書いた人を信頼できない Issue も拾わない（ラベルでは分からないので、オーケストレーターが書いた人を確かめる。director/core/next-work.ts の autoSkipOf）。
 */
import { FLOW, type ScopeLine } from "./flow.ts";
import { humanHeld, LABELS, labelFlags } from "./labels.ts";
import { type ScopedKind, SCOPED_KINDS, type TriageKind } from "./types.ts";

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

/** AI が実装からマージまで進めてよいか。見立て（危険度・手間）のどちらかが無ければ外 */
export function inAutoScope(names: readonly string[]): boolean {
  return SCOPED_KINDS.every((kind) => {
    const rank = rankOf(kind, names);
    return rank !== null && rank <= lineRank("auto", kind);
  });
}

export const prioritized = (names: readonly string[]): boolean =>
  rankOf("priority", names) !== null;

/** 自動のリファインメントで拾う上限より重い、危険度・手間のラベル */
export const overRefineLine = (names: readonly string[]): string[] =>
  FLOW.triage
    .filter((t) => names.includes(t.name))
    .filter((t) => SCOPED_KINDS.some((k) => k === t.kind && t.rank! > lineRank("refine", k)))
    .map((t) => t.name);

/** 人が持っているか、もう流れに乗っている（next:refine・next:implement は、自動で拾う前に付いた合図） */
function taken(names: readonly string[]): boolean {
  const f = labelFlags(names);
  return [humanHeld(f), f.human, f.refine, f.implement, names.includes(LABELS.working)].some(
    Boolean,
  );
}

export function autoRefinable(names: readonly string[]): boolean {
  if (!prioritized(names) || excluded(names)) return false;
  // 見立ての無い種類は上限の判定を通す（見立ては拾った後でもよい）
  return overRefineLine(names).length === 0 && !taken(names);
}

/**
 * 待ちの並びの順（小さいほど先）。人が頼んだもの・合図のそろったもの（自動のリファインメントを終えて実装に回ったものも）を、
 * 自動で拾ったリファインメントより先にする。その中は、優先度 → 自動の実装に回りそうな順（危険度と手間の見込みが低い順）。
 * 拾う上限より重い危険度・手間は、上限より 1 つ重い値にまとめる（その先の重さで並びを分けない）。見込みのラベルが無ければ、
 * 真ん中の値として数える。
 */
export function queueRank(names: readonly string[], autoPicked: boolean): number {
  const priorities = maxRank("priority") + 1;
  const priority = rankOf("priority", names) ?? priorities;
  const weight = (kind: ScopedKind): number => {
    const top = lineRank("refine", kind);
    return Math.min(rankOf(kind, names) ?? Math.ceil(top / 2), top + 1);
  };
  const likely = weight("risk") + weight("effort");
  const span = lineRank("refine", "risk") + 1 + (lineRank("refine", "effort") + 1) + 1;
  return ((autoPicked ? 1 : 0) * (priorities + 1) + priority) * span + likely;
}
