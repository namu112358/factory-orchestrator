import type { Mode } from "./api.ts";

export const MODE_WORDS: Record<Mode, string> = {
  shadow: "shadow モード",
  live: "動かす",
  paused: "止める",
};

/** 今の動かし方 */
export const MODE_NOW: Record<Mode, string> = {
  shadow: "shadow モード",
  live: "動いています",
  paused: "止めています",
};

export const KIND_WORDS: Record<string, string> = {
  "": "フォールバック",
  refine: "リファインメント",
  implement: "実装",
};

/** 自動の回の仕事（src/flow/core/flow.json） */
export const JOB_WORDS: Record<string, string> = {
  refine: "リファインメント",
  implement: "実装",
  fix: "直し",
  rereview: "レビューのやり直し",
  reassess: "見直し",
};

/** 起動の結果（src/dispatch/fire-flow.ts の recordAttempt が残す値） */
export const FIRE_RESULT_WORDS: Record<string, string> = {
  fired: "起動した",
  "rate-limited": "起動の上限",
  error: "一時の失敗",
  fatal: "起動できなかった",
};

/** ラベル付けの結果（src/dispatch/core/issue-label.ts の LabelRunResult） */
export const LABEL_RESULT_WORDS: Record<string, string> = {
  calling: "途中",
  chosen: "途中",
  retry: "受け直し中",
  written: "付けた",
  recorded: "記録だけ",
  unchanged: "付けるものなし",
  "over-limit": "24 時間の上限",
  "bad-key": "キーを断られた",
  billing: "支払いの問題",
  rejected: "要求を断られた",
  unusable: "使えない答え",
  "gave-up": "あきらめた",
};

/** 見立てのラベルを GitHub に付けるか */
export const LABEL_WRITE_WORDS = { false: "記録だけ", true: "GitHub に付ける" } as const;

/** Claude Code の見積もり（米ドル） */
export const formatCost = (usd: number): string => `$${usd.toFixed(2)}`;

/** 並べて出す日時。今年のものは年を省く（一覧で同じ年が続くと、読む所が埋もれる） */
export const formatShortTime = (ms: number, now = Date.now()): string => {
  const date = new Date(ms);
  if (date.getFullYear() !== new Date(now).getFullYear()) return formatTime(ms);
  return date.toLocaleString("ja-JP", {
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
};

/** 1680万のように、大きい数を上から 3 桁にまるめる */
export const formatCount = (count: number): string =>
  count.toLocaleString("ja-JP", { notation: "compact", maximumSignificantDigits: 3 });

export const formatTime = (ms: number): string =>
  new Date(ms).toLocaleString("ja-JP", { dateStyle: "medium", timeStyle: "short" });

/** 配布の記録は、日本時間の日ごとにまとまって届く */
const JST = "Asia/Tokyo";
export const formatDay = (ms: number): string =>
  new Date(ms).toLocaleDateString("ja-JP", { timeZone: JST, month: "numeric", day: "numeric" });
export const formatClock = (ms: number): string =>
  new Date(ms).toLocaleTimeString("ja-JP", { timeZone: JST, hour: "numeric", minute: "2-digit" });

export const formatMinutes = (minutes: number): string => {
  if (minutes < 60) return `${Math.round(minutes)} 分`;
  const hours = minutes / 60;
  return hours < 48 ? `${hours.toFixed(1)} 時間` : `${(hours / 24).toFixed(1)} 日`;
};
export const formatRate = (rate: number): string => `${Math.round(rate * 100)}%`;
export const formatTimes = (times: number): string => `${times.toFixed(2)} 回`;
