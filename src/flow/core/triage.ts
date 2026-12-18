/**
 * 人が `next:refine` を付けなくても、リファインメントの待ちに入れてよい Issue と、待ちの並びの順。ラベルの名前と順は flow.json の triage。
 *
 * 優先度のラベルがある Issue だけを拾う（人が一度見て優先度を付けたことを、拾ってよい印にする）。未決の点を AI が決めない
 * 危険度（exclude）・人待ち・人が進める Issue は拾わない。中身の判定は、リファインメントの手順（docs/jobs/refine.md）が
 * 質問（blocked）か人の番（refined-interactive）に倒す。
 */
import { FLOW } from "./flow.ts";
import { humanHeld, LABELS, labelFlags } from "./labels.ts";
import type { TriageKind } from "./types.ts";

const maxRank = (kind: TriageKind): number =>
  Math.max(0, ...FLOW.triage.filter((t) => t.kind === kind).map((t) => t.rank ?? 0));

/** 拾わない札のうち、その種類の名前のもの（risk:severe・effort:huge など） */
const excludedOf = (kind: TriageKind, names: readonly string[]): boolean =>
  FLOW.triage.some(
    (t) => t.kind === "exclude" && t.name.startsWith(`${kind}:`) && names.includes(t.name),
  );

/**
 * 同じ種類が 2 つ付いたら、優先度は急ぐ側、危険度と手間は重い側を採る（自動に回す側へ甘く倒さない）。拾わない危険度・手間は、
 * その種類で最も重い値より 1 つ重く数える（人が頼んだ待ちでも後ろに回す）
 */
const rankOf = (kind: TriageKind, names: readonly string[]): number | null => {
  if (kind !== "priority" && excludedOf(kind, names)) return maxRank(kind) + 1;
  const ranks = FLOW.triage
    .filter((t) => t.kind === kind && t.rank !== null && names.includes(t.name))
    .map((t) => t.rank!);
  if (ranks.length === 0) return null;
  return kind === "priority" ? Math.min(...ranks) : Math.max(...ranks);
};

const excluded = (names: readonly string[]): boolean =>
  FLOW.triage.some((t) => t.kind === "exclude" && names.includes(t.name));

export function autoRefinable(names: readonly string[]): boolean {
  const f = labelFlags(names);
  return (
    rankOf("priority", names) !== null &&
    !excluded(names) &&
    !humanHeld(f) &&
    !f.human &&
    // next:refine・next:implement があれば、自動で拾う前から流れに乗っている
    !f.refine &&
    !f.implement &&
    !names.includes(LABELS.working)
  );
}

/**
 * 待ちの並びの順（小さいほど先）。人が頼んだもの・合図のそろったもの（自動のリファインメントを終えて実装に回ったものも）を、
 * 自動で拾ったリファインメントより先にする。その中は、優先度 → 自動の実装に回りそうな順（危険度と手間の見込みが低い順）。
 * 見込みのラベルが無ければ、真ん中の値として数える。
 */
export function queueRank(names: readonly string[], autoPicked: boolean): number {
  const priorities = maxRank("priority") + 1;
  const priority = rankOf("priority", names) ?? priorities;
  const risk = rankOf("risk", names) ?? Math.ceil(maxRank("risk") / 2);
  const effort = rankOf("effort", names) ?? Math.ceil(maxRank("effort") / 2);
  const likely = risk + effort;
  const span = maxRank("risk") + 1 + (maxRank("effort") + 1) + 1;
  return ((autoPicked ? 1 : 0) * (priorities + 1) + priority) * span + likely;
}
