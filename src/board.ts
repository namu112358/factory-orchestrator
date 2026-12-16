import { renderBoard, renderNotPlan } from "./core/board.ts";
import { DIRECTOR_NAME } from "./director.ts";
import { checkKey } from "./ingest.ts";
import { rejectJson } from "./rejection.ts";

/** 盤面の答えのヘッダー（外の読み込みを許さない・残さない・送り元を渡さない） */
const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
} as const;

/**
 * GET /board（Issue #172）: 決め方 plan の台帳を、1 枚の HTML の表で返す（30 秒ごとに読み直す）。
 * 鍵は `GET /state` と同じ読むだけの鍵（`STATE_READ_KEY`）を `Authorization: Bearer <鍵>` のヘッダーだけで受ける
 * （クエリでは受けない。鍵を URL・履歴・ログに残さない）。合わなければ 401。
 * 決め方が plan でないときは、決め方の名前と「plan のときだけ表が出る」旨を返す。組み立ては src/core/board.ts
 */
export async function handleBoard(request: Request, env: Env): Promise<Response> {
  const auth = request.headers.get("authorization");
  const given = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
  const keyFailure = await checkKey(env.STATE_READ_KEY, given);
  if (keyFailure) return rejectJson("認められません", 401, keyFailure);
  const snapshot = await env.DIRECTOR.getByName(DIRECTOR_NAME).boardSnapshot();
  const now = Date.now();
  const html =
    snapshot.engine === "plan" ? renderBoard(snapshot, now) : renderNotPlan(snapshot.engine, now);
  return new Response(html, { status: 200, headers: HEADERS });
}
