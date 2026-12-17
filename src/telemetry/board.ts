import { DIRECTOR_NAME } from "../director/contract.ts";
import { checkKey } from "../ingest/ingest.ts";
import { rejectJson } from "../ingest/rejection.ts";
import { renderBoard } from "./core/board.ts";

/** 盤面の答えのヘッダー（外の読み込みを許さない・残さない・送り元を渡さない） */
const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
} as const;

/**
 * GET /board: 決め方 plan の台帳を、1 枚の HTML の表で返す（30 秒ごとに読み直す）。
 * 鍵は `GET /state` と同じ読むだけの鍵（`STATE_READ_KEY`）を `Authorization: Bearer <鍵>` のヘッダーだけで受ける
 * （クエリでは受けない。鍵を URL・履歴・ログに残さない）。合わなければ 401。
 * 組み立ては src/telemetry/core/board.ts
 */
export async function handleBoard(request: Request, env: Env): Promise<Response> {
  const auth = request.headers.get("authorization");
  const given = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
  const keyFailure = await checkKey(env.STATE_READ_KEY, given);
  if (keyFailure) return rejectJson("認められません", 401, keyFailure);
  const snapshot = await env.DIRECTOR.getByName(DIRECTOR_NAME).boardSnapshot();
  const now = Date.now();
  const html = renderBoard(snapshot, now);
  return new Response(html, { status: 200, headers: HEADERS });
}
