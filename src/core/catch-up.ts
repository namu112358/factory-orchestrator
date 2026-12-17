/**
 * 指揮が書けない状態から戻ったときの追いつき（Issue #327）。GitHub も Cloudflare も読まず、時刻は引数で受ける。
 * - 戻りの判定: D1 に書けない（d1_status の failing）→ 書ける、と、書く量の絞り（core/throttle.ts）が日替わりで解けたとき。
 * - 追いつき待ちの印: 戻りを見つけたら 1 行で立て、印がある最初の回で開いている Issue を全部見直しに積み、印を下ろす。
 * - 落とした Webhook の数え方: リポジトリの Webhook の配達の一覧から、書けなくなった時刻以降の 2xx でない配達を数える。
 */
import type { ThrottleState } from "./throttle.ts";

/** 何から戻ったか。d1: D1 に書けない状態から・throttle: 書く量の絞りから */
export type CatchUpCause = "d1" | "throttle";

/** 追いつき待ちの印。at: 戻った時刻・since: 書けなくなった時刻（落とした配達を数える起点） */
export type CatchUpMark = { cause: CatchUpCause; since: number; at: number };

/**
 * D1 に書けない状態から戻ったか。before: 前の状態（null は記録が無い＝書けていた）・failing: 今の書き込みで書けなかったか。
 * 書けない → 書ける、に変わったときだけ、印を返す（since は書けなくなった時刻）
 */
export function d1Recovery(
  before: { failing: boolean; since: number } | null,
  failing: boolean,
  now: number,
): CatchUpMark | null {
  if (before === null || !before.failing || failing) return null;
  return { cause: "d1", since: before.since, at: now };
}

/**
 * 書く量の絞りが解けたか（core/throttle.ts の nextThrottle の前後）。絞っていた（current が null でない）のに、
 * 次の状態が null（日が替わって戻った）になったときだけ、印を返す（since は絞りに入った時刻）
 */
export function throttleRecovery(
  current: ThrottleState | null,
  next: ThrottleState | null,
  now: number,
): CatchUpMark | null {
  if (current === null || next !== null) return null;
  return { cause: "throttle", since: current.since, at: now };
}

/**
 * 印を重ねる（使う前に別の戻りが来たとき）。印は 1 つにまとめ、落とした配達は早い方の since から数える。
 * 戻った時刻は遅い方・理由は新しい方
 */
export function mergeMark(existing: CatchUpMark | null, incoming: CatchUpMark): CatchUpMark {
  if (existing === null) return incoming;
  return {
    cause: incoming.cause,
    since: Math.min(existing.since, incoming.since),
    at: Math.max(existing.at, incoming.at),
  };
}

/** 配達の一覧を読めなかった理由。no-token: 読みのトークンが無い・forbidden: 権限が無い・not-found: Webhook が見つからない・
 * ambiguous: 受け口の Webhook が 2 つ以上ある・api-error: API の失敗 */
export type DeliveryReadFailure =
  | "no-token"
  | "forbidden"
  | "not-found"
  | "ambiguous"
  | "api-error";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : null;

/** 受け口の道（Webhook の config.url の道がこれで終わるものを探す） */
export const INGEST_PATH = "/github";

/**
 * `GET /repos/{owner}/{repo}/hooks` の答えから、受け口（道が `/github` で終わる URL）に送る Webhook の ID を探す。
 * 見つからない・2 つ以上あるときは読めない理由を返す。URL として読めない値は数えない
 */
export function findHookId(json: unknown): { id: number } | { failure: "not-found" | "ambiguous" } {
  if (!Array.isArray(json)) return { failure: "not-found" };
  const ids = json.flatMap((row): number[] => {
    const r = obj(row);
    const id = r?.["id"];
    const url = obj(r?.["config"])?.["url"];
    if (typeof id !== "number" || !Number.isSafeInteger(id) || typeof url !== "string") return [];
    let path: string;
    try {
      path = new URL(url).pathname;
    } catch {
      return [];
    }
    return path.replace(/\/+$/, "").endsWith(INGEST_PATH) ? [id] : [];
  });
  if (ids.length === 0) return { failure: "not-found" };
  if (ids.length > 1) return { failure: "ambiguous" };
  return { id: ids[0] };
}

/** 1 ページ分の数え。failed: 2xx でない配達の数・reachedSince: since より前の配達に出会った（次のページは読まない） */
export type DeliveryPage = { failed: number; reachedSince: boolean };

/**
 * `GET /repos/{owner}/{repo}/hooks/{id}/deliveries` の 1 ページ（新しい順）を数える。delivered_at が since 以降で、
 * status_code が 2xx でない配達を数える。since より前の配達に出たら、そこで止める。形の合わない行は数えない
 */
export function countFailedDeliveries(json: unknown, since: number): DeliveryPage {
  let failed = 0;
  if (!Array.isArray(json)) return { failed, reachedSince: true };
  for (const row of json) {
    const r = obj(row);
    const raw = r?.["delivered_at"];
    const at = typeof raw === "string" ? Date.parse(raw) : Number.NaN;
    if (!Number.isFinite(at)) continue;
    if (at < since) return { failed, reachedSince: true };
    const status = r?.["status_code"];
    if (typeof status !== "number" || status < 200 || status >= 300) failed++;
  }
  return { failed, reachedSince: false };
}

/** 配達の一覧を読むページの上限（1 ページ 100 件） */
export const MAX_DELIVERY_PAGES = 5;

/** 落とした配達の数え。failed: 数（読めなければ null）・reason: 読めなかった理由・complete: since まで読み切ったか */
export type DeliveryCount =
  | { failed: number; complete: boolean; reason: null }
  | { failed: null; complete: false; reason: DeliveryReadFailure };

/** GitHub の API の status から、読めなかった理由を決める（401・403・404 は権限が無い。GitHub は権限の無い hooks を 404 で返す） */
export function deliveryFailureOf(status: number): DeliveryReadFailure {
  return status === 401 || status === 403 || status === 404 ? "forbidden" : "api-error";
}
