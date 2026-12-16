import type { StatusLabel } from "./types.ts";

/**
 * ラベルの組（Issue #66。本番のリポジトリの組にそろえた）。名前・説明・色の一覧と、作るコマンドは docs/labels.md にある。
 * - refine: リファインメントの仕事を頼む札（人が付ける。回を取ったら係が外す）
 * - status:ready: 整った（着手してよい条件を満たした）
 * - implement:auto: AI に実装させてよい・implement:interactive: 人と対話するセッションで進める（係は起動しない）
 * - needs:answer: 人が問いに答えるのを待つ・needs:help: 人の助けが要る（人の番のラベル）
 * - status:in-progress: AI が回を取って作業中（PoC だけのラベル）
 */
export const LABELS = {
  refine: "refine",
  ready: "status:ready",
  inProgress: "status:in-progress",
  auto: "implement:auto",
  interactive: "implement:interactive",
  answer: "needs:answer",
  help: "needs:help",
} as const satisfies Record<string, StatusLabel>;

/**
 * 旧ラベルと、同じに扱う新しいラベル。旧ラベルは読むときだけ新しいラベルと同じに扱い、係は新しいラベルだけを書く
 * （開いている Issue に残った status:blocked-question・status:needs-human は、見直しが係のラベルとして外す。core/label-of.ts の OWN_LABELS）
 */
export const OLD_LABELS: Readonly<Record<string, StatusLabel>> = {
  "refine:auto": LABELS.refine,
  "status:blocked-question": LABELS.answer,
  "status:needs-human": LABELS.help,
};

/** 旧ラベルなら、同じに扱う新しいラベルの名前に直す（ほかはそのまま） */
export function normalizeLabel(name: string): string {
  return OLD_LABELS[name] ?? name;
}

/** Issue のラベル（旧ラベルは新しいラベルとして読む）のうち、係が見るもの */
export type LabelFlags = {
  refine: boolean;
  ready: boolean;
  auto: boolean;
  interactive: boolean;
  answer: boolean;
  help: boolean;
};

export function labelFlags(names: readonly string[]): LabelFlags {
  const set = new Set(names.map(normalizeLabel));
  return {
    refine: set.has(LABELS.refine),
    ready: set.has(LABELS.ready),
    auto: set.has(LABELS.auto),
    interactive: set.has(LABELS.interactive),
    answer: set.has(LABELS.answer),
    help: set.has(LABELS.help),
  };
}

/** 人の番のラベル（needs:answer・needs:help）があるか。ある Issue は、待ちに入れない・起動しない */
export function humanHeld(f: LabelFlags): boolean {
  return f.answer || f.help;
}

/** AI に実装させてよいか（implement:auto があり、implement:interactive が無い） */
export function autoImplement(f: LabelFlags): boolean {
  return f.auto && !f.interactive;
}

/**
 * 着手の合図（実装の待ちに入れてよい）。status:ready と implement:auto がそろい、implement:interactive と
 * 人の番のラベルが無いときだけ。片方だけでは、待ちに入れない
 */
export function startSignal(f: LabelFlags): boolean {
  return f.ready && autoImplement(f) && !humanHeld(f);
}

/** 人の番のラベル（旧ラベルを含む） */
export function isHumanLabel(name: string): boolean {
  const n = normalizeLabel(name);
  return n === LABELS.answer || n === LABELS.help;
}

/** 着手の合図に関わるラベル（付けた・外したときに、合図がそろったかを読み直す） */
export function isSignalLabel(name: string): boolean {
  const n = normalizeLabel(name);
  return n === LABELS.ready || n === LABELS.auto || n === LABELS.interactive;
}
