import { FLOW } from "./flow.ts";
import type { StatusLabel } from "./types.ts";

/** 色・説明・だれが付けるかは flow.json の labels */
export const LABELS = {
  refine: "refine",
  ready: "status:ready",
  inProgress: "status:in-progress",
  auto: "implement:auto",
  interactive: "implement:interactive",
  answer: "needs:answer",
  help: "needs:help",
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
  ready: boolean;
  auto: boolean;
  interactive: boolean;
  answer: boolean;
  help: boolean;
};

export function labelFlags(names: readonly string[]): LabelFlags {
  const set = new Set(names);
  return {
    refine: set.has(LABELS.refine),
    ready: set.has(LABELS.ready),
    auto: set.has(LABELS.auto),
    interactive: set.has(LABELS.interactive),
    answer: set.has(LABELS.answer),
    help: set.has(LABELS.help),
  };
}

/** ある Issue は、待ちに入れない・起動しない */
export function humanHeld(f: LabelFlags): boolean {
  return f.answer || f.help;
}

export function autoImplement(f: LabelFlags): boolean {
  return f.auto && !f.interactive;
}

/** 着手の合図（実装の待ちに入れてよい） */
export function startSignal(f: LabelFlags): boolean {
  return f.ready && autoImplement(f) && !humanHeld(f);
}

export function isHumanLabel(name: string): boolean {
  return name === LABELS.answer || name === LABELS.help;
}

/** 付けた・外したときに、合図がそろったかを読み直すラベル */
export function isSignalLabel(name: string): boolean {
  return name === LABELS.ready || name === LABELS.auto || name === LABELS.interactive;
}
