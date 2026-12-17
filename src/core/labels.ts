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

/** ラベルの名前・色（6 桁の 16 進。# なし）・説明 */
export type LabelSpec = { name: StatusLabel; color: string; description: string };

/**
 * リポジトリに作るラベルの組（Issue #349）。色と説明は docs/labels.md の「ラベルを作る」のコマンドと同じ値
 * （test/core/labels.test.ts で縛る）。新しいリポジトリの一式を作る道具（scripts/provision-repository.ts）が読む
 */
export const LABEL_SPECS: readonly LabelSpec[] = [
  {
    name: LABELS.refine,
    color: "c5def5",
    description: "リファインメントの仕事を頼む札（回を取ったら係が外す）",
  },
  { name: LABELS.ready, color: "0e8a16", description: "整った（着手してよい条件を満たした）" },
  { name: LABELS.auto, color: "5319e7", description: "AI に実装させてよい" },
  {
    name: LABELS.interactive,
    color: "d4c5f9",
    description: "人と対話するセッションで進める（係は起動しない）",
  },
  { name: LABELS.answer, color: "d93f0b", description: "人が問いに答えるのを待つ" },
  { name: LABELS.help, color: "b60205", description: "人の助けが要る" },
  { name: LABELS.inProgress, color: "fbca04", description: "AI が回を取って作業中（PoC だけ）" },
];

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
