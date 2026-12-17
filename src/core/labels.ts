import { FLOW } from "./flow.ts";
import type { StatusLabel } from "./types.ts";

/** ラベルの組（Issue #66）。色・説明・だれが付けるかは flow.json の labels */
export const LABELS = {
  refine: "refine",
  ready: "status:ready",
  inProgress: "status:in-progress",
  auto: "implement:auto",
  interactive: "implement:interactive",
  answer: "needs:answer",
  help: "needs:help",
} as const satisfies Record<string, StatusLabel>;

/** ラベルの名前・色（6 桁の 16 進。# なし）・説明 */
export type LabelSpec = { name: StatusLabel; color: string; description: string };

/** リポジトリに作るラベルの組（新しいリポジトリの一式を作る道具 scripts/provision-repository.ts が読む） */
export const LABEL_SPECS: readonly LabelSpec[] = FLOW.labels.map(
  ({ name, color, description }) => ({
    name,
    color,
    description,
  }),
);

/** Issue のラベルのうち、係が見るもの（名前をそのまま読む） */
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

/** 人の番のラベル（needs:answer・needs:help） */
export function isHumanLabel(name: string): boolean {
  return name === LABELS.answer || name === LABELS.help;
}

/** 着手の合図に関わるラベル（付けた・外したときに、合図がそろったかを読み直す） */
export function isSignalLabel(name: string): boolean {
  return name === LABELS.ready || name === LABELS.auto || name === LABELS.interactive;
}
