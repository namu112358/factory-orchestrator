import type { Job } from "./types.ts";

/** 全リポジトリに共通の設定「2 体で実装する」の行から読む。行が無い・知らない値は、切にする */
export const pairModeOn = (row: { mode: unknown } | null): boolean => row?.mode === "on";

/** 2 体で進めうる仕事。ほかの仕事では、設定が入でも 1 体で進める */
export const pairable = (job: Job): boolean => job === "implement";
