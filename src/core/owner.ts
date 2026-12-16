import { SESSION_ID } from "./run.ts";

/**
 * `POST /owner` の答え。セッションが、回の持ち主として、まだ外へ送ってよいか。
 * - current: そのセッションが取った回が、今の回のまま（終わりをまだ受けていない）
 * - stale: そのセッションは前に回を取ったが、その回はもう終わった（出し直した・終わりを受けた・人が止めた）
 * - unknown: そのセッションは回を取ったことが無い（係の仕事ではないセッション）
 */
export type OwnerAnswer = "current" | "stale" | "unknown";

/** `/owner` の本文。sessionIds: 聞くセッションの ID（フックの入力の session_id と、あれば環境変数のもの。重なりは除く） */
export type OwnerInput = { sessionIds: string[] };

const isSessionId = (v: unknown): v is string => typeof v === "string" && SESSION_ID.test(v);

/**
 * `/owner` の本文を確かめる。`{ "session_id": "...", "env_session_id": "<任意>" }`。どちらも `/claim` の session_id と同じ形。
 * 形が合わなければ null
 */
export function parseOwnerInput(input: unknown): OwnerInput | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const r = input as Record<string, unknown>;
  if (!isSessionId(r.session_id)) return null;
  if (r.env_session_id === undefined || r.env_session_id === r.session_id) {
    return { sessionIds: [r.session_id] };
  }
  if (!isSessionId(r.env_session_id)) return null;
  return { sessionIds: [r.session_id, r.env_session_id] };
}

/** 名乗りうる ID ごとの答えをまとめる。どれかが current なら current、どれかが stale なら stale、ほかは unknown */
export function combineOwner(answers: readonly OwnerAnswer[]): OwnerAnswer {
  if (answers.includes("current")) return "current";
  return answers.includes("stale") ? "stale" : "unknown";
}
