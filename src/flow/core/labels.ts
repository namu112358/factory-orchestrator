import { FLOW } from "./flow.ts";
import type { StatusLabel } from "./types.ts";

/** 色・説明・だれが付けるかは flow.json の labels */
export const LABELS = {
  refine: "next:refine",
  research: "next:research",
  implement: "next:implement",
  human: "next:human",
  working: "state:working",
  answer: "state:needs-answer",
  help: "state:needs-help",
} as const satisfies Record<string, StatusLabel>;

/** color は 6 桁の 16 進（# なし） */
export type LabelSpec = { name: string; color: string; description: string };

/** scripts/provision-repository.ts が読む。番のラベルと、自動のリファインメントの拾い方のラベル（flow.json の triage） */
export const LABEL_SPECS: readonly LabelSpec[] = [...FLOW.labels, ...FLOW.triage].map(
  ({ name, color, description }) => ({
    name,
    color,
    description,
  }),
);

export type LabelFlags = {
  refine: boolean;
  research: boolean;
  implement: boolean;
  human: boolean;
  answer: boolean;
  help: boolean;
};

export function labelFlags(names: readonly string[]): LabelFlags {
  const set = new Set(names);
  return {
    refine: set.has(LABELS.refine),
    research: set.has(LABELS.research),
    implement: set.has(LABELS.implement),
    human: set.has(LABELS.human),
    answer: set.has(LABELS.answer),
    help: set.has(LABELS.help),
  };
}

/** ある Issue は、待ちに入れない・起動しない */
export function humanHeld(f: LabelFlags): boolean {
  return f.answer || f.help;
}

/** 人が AI に頼む合図のどれかが付いている（進めてよいかは、人待ち・next:human・種類を別に見る） */
export const hasSignal = (f: LabelFlags): boolean =>
  [f.refine, f.research, f.implement].some(Boolean);

/** 答えだけを待っていて、人が止める・進め方を決めるラベルを足していない */
export function onlyAnswer(f: LabelFlags): boolean {
  return f.answer && ![f.help, f.human, hasSignal(f)].some(Boolean);
}

export function autoImplement(f: LabelFlags): boolean {
  return f.implement && !f.human;
}

/** 着手の合図（実装の待ちに入れてよい）。next:human と並んだら、人が進めるほうが勝つ */
export function startSignal(f: LabelFlags): boolean {
  return autoImplement(f) && !humanHeld(f);
}

/** 整えを終えた（実装か人の進め方が決まった）。前の status:ready にあたる */
export function decided(f: LabelFlags): boolean {
  return f.implement || f.human;
}

export function isHumanLabel(name: string): boolean {
  return name === LABELS.answer || name === LABELS.help;
}

/** 付けた・外したときに、合図がそろったかを読み直すラベル */
export function isSignalLabel(name: string): boolean {
  return name === LABELS.implement || name === LABELS.human;
}
