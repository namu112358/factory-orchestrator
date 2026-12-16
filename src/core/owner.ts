import { SESSION_ID } from "./run.ts";
import type { IssueState, Job } from "./types.ts";

/**
 * `POST /owner` の答え。セッションが、回の持ち主として、まだ外へ送ってよいか。
 * - current: そのセッションが取った回が、今の回のまま（終わりをまだ受けていない）
 * - stale: そのセッションは前に回を取ったが、その Issue の回はもう進んだ（出し直した・終わりを受けた・人の番に戻った）
 * - unknown: そのセッションは回を取ったことが無い（係の仕事ではないセッション）
 */
export type OwnerAnswer = "current" | "stale" | "unknown";

/** `/owner` の本文。sessionIds: 聞くセッションの ID（フックの入力の session_id と、あれば環境変数のもの。重なりは除く） */
export type OwnerInput = { sessionIds: string[] };

/** セッションが取った回（指揮の claims の 1 行）。outcome: 受けた終わり方（まだなら null） */
export type OwnerClaim = { issue: number; run: number; job: Job; outcome: string | null };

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

/**
 * セッションがいちばん新しく取った回（claim）と、その Issue の今の状態（state）から、答えを決める。
 * current は、終わりをまだ受けておらず、回が今のもので、番が AI か外のとき。
 * 外の番を current に含めるのは、実装の回が PR を作ると、`/done` より先に PR の出来事で外の番に移ることがあるため
 * （その後の push・PR の書き直しを断らない）。外の番から直しを起動すると回が進むので、前の回は stale になる。
 */
export function ownerOf(claim: OwnerClaim | null, state: IssueState | null): OwnerAnswer {
  if (!claim) return "unknown";
  if (claim.outcome !== null || !state || state.run !== claim.run) return "stale";
  if (state.turn === "ai") return state.phase === "working" ? "current" : "stale";
  return state.turn === "outside" ? "current" : "stale";
}

/** 名乗りうる ID ごとの答えをまとめる。どれかが current なら current、どれかが stale なら stale、ほかは unknown */
export function combineOwner(answers: readonly OwnerAnswer[]): OwnerAnswer {
  if (answers.includes("current")) return "current";
  return answers.includes("stale") ? "stale" : "unknown";
}
