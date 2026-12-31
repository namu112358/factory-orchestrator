import type { Mode } from "./api.ts";

export const MODE_WORDS: Record<Mode, string> = {
  shadow: "shadow",
  live: "running",
  paused: "stop",
};

export const MODE_NOTES: Record<Mode, string> = {
  shadow:
    "することを記録するだけで、新しい AI の起動も GitHub への書き込みもしません。もう動いている AI は続き、PR も作ります。",
  live: "AI を起動し、GitHub に書き込みます。",
  paused:
    "新しい AI の起動も GitHub への書き込みもしません。もう動いている AI の push と PR の操作も断ります。確実に止めるには、Claude の画面でセッションも止めます。",
};

export const ASK_STATE_WORDS = {
  waiting: "答えを待っています",
  answered: "答えが返りました",
  failed: "起動できませんでした",
  silent: "起動しましたが、答えが返りませんでした",
} as const;

export const KIND_WORDS: Record<string, string> = {
  "": "フォールバック",
  refine: "リファインメント",
  implement: "実装",
};

/** 自動の回の仕事（src/flow/core/flow.json） */
export const JOB_WORDS: Record<string, string> = {
  refine: "リファインメント",
  research: "調査",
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
  waiting: "Routine の答え待ち",
  written: "付けた",
  recorded: "記録だけ",
  unchanged: "付けるものなし",
  // 前にあった 1 日の回数の上限で見送った記録
  "over-limit": "見送り（前の 1 日の上限）",
  "bad-key": "キーを断られた",
  billing: "支払いの問題",
  "spend-limit": "月の上限",
  rejected: "要求を断られた",
  unusable: "使えない答え",
  "no-key": "見立てなし（Routine を使えず、キーも無い）",
  paused: "見送り（止めている間）",
  "gave-up": "あきらめた",
};

/** どちらで見立てたか（src/dispatch/core/issue-label.ts の LabelSource） */
export const LABEL_SOURCE_WORDS: Readonly<Record<string, string>> = {
  routine: "Routine",
  claude: "Claude API",
};

/** Claude API のキーが使えなかった理由（src/dispatch/core/claude-keys.ts の KeyFailure） */
export const KEY_FAILURE_WORDS: Readonly<Record<string, string>> = {
  "bad-key": "無効か、権限がありません",
  billing: "残高か支払いに問題があります",
  "spend-limit": "月の上限に達しました",
  "rate-limited": "短い間の回数の上限に達しました",
  refused: "断られました（月の上限に達したときも、こうなることがあります）",
};

/** リファインメントの後の 2 つめの見立ての結果（src/dispatch/core/second-opinion.ts の OpinionResult） */
export const OPINION_RESULT_WORDS: Readonly<Record<string, string>> = {
  calling: "途中",
  agreed: "そのまま",
  raised: "重いほうを採った",
  ignored: "重かったが、記録だけ",
  "no-key": "2 つめなし（キーが無い）",
  unreachable: "2 つめなし（届かない）",
  "not-open": "2 つめなし（Issue が閉じている）",
  paused: "2 つめなし（止めている間は聞かない）",
  "over-limit": "2 つめなし（前の 1 日の上限）",
  "bad-key": "2 つめなし（キーを断られた）",
  billing: "2 つめなし（支払いの問題）",
  "spend-limit": "2 つめなし（月の上限）",
  rejected: "2 つめなし（要求を断られた）",
  unusable: "2 つめなし（使えない答え）",
};

/** ラベル付けで選べるモデル（src/dispatch/core/issue-label.ts の LABEL_MODELS と同じ） */
export const LABEL_MODEL_WORDS: Readonly<Record<string, string>> = {
  "claude-sonnet-5-6": "Sonnet 5.6（既定）",
  "claude-opus-5-6": "Opus 5.6（Sonnet の 2 倍の料金）",
  "claude-haiku-5-5": "Haiku 5.5（いちばん安い）",
};

/** 見立てのラベルを GitHub に付けるか */
export const LABEL_WRITE_WORDS = { false: "記録だけ", true: "GitHub に付ける" } as const;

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

export const formatTime = (ms: number): string =>
  new Date(ms).toLocaleString("ja-JP", { dateStyle: "medium", timeStyle: "short" });
