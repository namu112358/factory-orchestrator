import { isRejection, rejectionKey, type RejectReason } from "./core/rejection.ts";
import { repositoryOf } from "./repository.ts";

/** 受け口が付けた「断った理由」の印（応答 → 理由）。応答そのものは変えない */
const reasons = new WeakMap<Response, RejectReason>();

/** 断る応答に理由の印を付けて、そのまま返す */
export function reject(response: Response, reason: RejectReason): Response {
  reasons.set(response, reason);
  return response;
}

/** 断る応答（JSON の { error }）を作り、理由の印を付ける */
export function rejectJson(error: string, status: number, reason: RejectReason): Response {
  return reject(Response.json({ error }, { status }), reason);
}

/**
 * 断った応答なら、rejected_requests に数を 1 足す（同じ分・口・メソッド・状態・理由・鍵の種類は 1 行にまとめる）。
 * 残すのはパス・メソッドを丸めた名前・状態・理由・鍵の来方だけ（値は読まない）。
 * 書き込みに失敗しても投げない（応答はもう決まっている。断る応答を返すことが先）。
 */
export async function recordRejection(
  env: Env,
  request: Request,
  response: Response,
  at: number,
): Promise<void> {
  if (!isRejection(response.status)) return;
  try {
    const k = rejectionKey({
      pathname: new URL(request.url).pathname,
      method: request.method,
      status: response.status,
      reason: reasons.get(response) ?? null,
      has: (name) => request.headers.has(name),
      authorization: request.headers.get("authorization"),
      at,
    });
    await env.DB.prepare(
      `INSERT INTO rejected_requests
         (repository, minute, port, method, status, reason, key_kind, count, first_at, last_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT (repository, minute, port, method, status, reason, key_kind) DO UPDATE SET
         count = count + 1,
         first_at = MIN(first_at, excluded.first_at),
         last_at = MAX(last_at, excluded.last_at)`,
    )
      .bind(repositoryOf(env), k.minute, k.port, k.method, k.status, k.reason, k.keyKind, at, at)
      .run();
  } catch (error) {
    console.error("断ったリクエストを記録できませんでした", error);
  }
}
