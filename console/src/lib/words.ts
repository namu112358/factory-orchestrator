import type { Mode } from "./api.ts";

export const MODE_WORDS: Record<Mode, string> = {
  shadow: "見るだけ",
  live: "動かす",
  paused: "止める",
};

/** 切り替えられない人に見せる、今の動かし方 */
export const MODE_NOW: Record<Mode, string> = {
  shadow: "見るだけ",
  live: "動いています",
  paused: "止めています",
};

export const KIND_WORDS: Record<string, string> = {
  "": "すべての仕事",
  refine: "設計",
  implement: "実装",
};

export const formatTime = (ms: number): string =>
  new Date(ms).toLocaleString("ja-JP", { dateStyle: "medium", timeStyle: "short" });
