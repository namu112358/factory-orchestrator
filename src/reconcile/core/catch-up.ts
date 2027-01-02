/**
 * オーケストレーターが書けない状態から戻ったときの追いつき。
 * - 戻りの判定: D1 に書けない（d1_status の failing）→ 書ける、と、書く量の絞り（core/throttle.ts）が日替わりで解けたとき。
 * - 追いつき待ちの印: 戻りを見つけたら 1 行で立て、印がある最初の回で開いている Issue を全部見直しに積み、印を下ろす。
 * - 落とした Webhook の数え方: リポジトリの Webhook（無ければ GitHub App の Webhook）の配達の一覧から、書けなくなった時刻以降の
 *   2xx でない配達を数える。App の配達はアカウントの全部のリポジトリの分が混ざるので、このリポジトリの分だけを数える。
 */
import * as v from "valibot";

import type { ThrottleState } from "../../d1/core/throttle.ts";
import { limitOf } from "../../flow/core/limits.ts";
import { record } from "../../flow/core/schema.ts";
import { id as idField, isoTime, nested, orNull, rows, text } from "../../github/core/schema.ts";

export type CatchUpCause = "d1" | "throttle";

/** at: 戻った時刻・since: 書けなくなった時刻（落とした配達を数える起点） */
export type CatchUpMark = { cause: CatchUpCause; since: number; at: number };

/** before が null なら記録が無い（書けていた）。書けない → 書ける、に変わったときだけ、印を返す */
export function d1Recovery(
  before: { failing: boolean; since: number } | null,
  failing: boolean,
  now: number,
): CatchUpMark | null {
  if (before === null || !before.failing || failing) return null;
  return { cause: "d1", since: before.since, at: now };
}

/** current・next は core/throttle.ts の nextThrottle の前後。next が null なら日が替わって戻った */
export function throttleRecovery(
  current: ThrottleState | null,
  next: ThrottleState | null,
  now: number,
): CatchUpMark | null {
  if (current === null || next !== null) return null;
  return { cause: "throttle", since: current.since, at: now };
}

/** 使う前に別の戻りが来たとき、印は 1 つにまとめ、落とした配達は早い方の since から数える */
export function mergeMark(existing: CatchUpMark | null, incoming: CatchUpMark): CatchUpMark {
  if (existing === null) return incoming;
  return {
    cause: incoming.cause,
    since: Math.min(existing.since, incoming.since),
    at: Math.max(existing.at, incoming.at),
  };
}

/** ambiguous: 受け口の Webhook が 2 つ以上ある */
export type DeliveryReadFailure =
  | "no-token"
  | "forbidden"
  | "not-found"
  | "ambiguous"
  | "api-error";

const hookRow = record({ id: idField, config: nested({ url: text }) });

const deliveryRow = record({
  delivered_at: isoTime,
  status_code: orNull(v.number()),
  repository_id: idField,
});

/** Webhook の config.url の道がこれで終わるものを受け口と見る */
const INGEST_PATH = "/github";

/** Webhook の config.url が受け口を指すか */
export function isIngestUrl(url: string | null): boolean {
  if (url === null) return false;
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return false;
  }
  return path.replace(/(?<!\/)\/+$/u, "").endsWith(INGEST_PATH);
}

/** `GET /repos/{owner}/{repo}/hooks` の答えを読む */
export function findHookId(json: unknown): { id: number } | { failure: "not-found" | "ambiguous" } {
  const ids = v.parse(rows(hookRow), json).flatMap((r): number[] => {
    const id = r?.id ?? null;
    return id !== null && isIngestUrl(r?.config.url ?? null) ? [id] : [];
  });
  if (ids.length > 1) return { failure: "ambiguous" };
  const [id] = ids;
  return id === undefined ? { failure: "not-found" } : { id };
}

/** `GET /app/hook/config` の答えが受け口を指すか */
export const appHookIsIngest = (json: unknown): boolean =>
  isIngestUrl(v.parse(nested({ url: text }), json).url);

/** `GET /repos/{owner}/{repo}` の答えの id（読めなければ null） */
export const repositoryIdOf = (json: unknown): number | null =>
  v.parse(nested({ id: idField }), json).id;

/** このリポジトリの、2xx でない（応答の無いものも含む）配達か。repositoryId が無ければ、リポジトリは問わない */
function isFailedDelivery(
  row: { status_code: number | null; repository_id: number | null } | null,
  repositoryId: number | undefined,
): boolean {
  if (repositoryId !== undefined && row?.repository_id !== repositoryId) return false;
  const status = row?.status_code ?? null;
  return status === null || status < 200 || status >= 300;
}

/** reachedSince: since より前の配達に出会った（次のページは読まない） */
type DeliveryPage = { failed: number; reachedSince: boolean };

/**
 * 配達の一覧（`GET /repos/{owner}/{repo}/hooks/{id}/deliveries`・`GET /app/hook/deliveries`）の 1 ページは新しい順なので、
 * since より前の配達に出たら止める。repositoryId を渡すと、repository_id がそれと同じ行だけを数える
 * （since に届いたかは、ほかのリポジトリの行も含めて見る）
 */
export function countFailedDeliveries(
  json: unknown,
  since: number,
  repositoryId?: number,
): DeliveryPage {
  let failed = 0;
  if (!Array.isArray(json)) return { failed, reachedSince: true };
  for (const r of v.parse(rows(deliveryRow), json)) {
    const at = r?.delivered_at ?? null;
    if (at === null) continue;
    if (at < since) return { failed, reachedSince: true };
    if (isFailedDelivery(r, repositoryId)) failed++;
  }
  return { failed, reachedSince: false };
}

/** 1 ページ 100 件 */
export const MAX_DELIVERY_PAGES = limitOf("delivery-pages");

/** complete: since まで読み切ったか */
export type DeliveryCount =
  | { failed: number; complete: boolean; reason: null }
  | { failed: null; complete: false; reason: DeliveryReadFailure };

/** GitHub は権限の無い hooks を 404 で返すので、404 も権限が無いと読む */
export function deliveryFailureOf(status: number): DeliveryReadFailure {
  return status === 401 || status === 403 || status === 404 ? "forbidden" : "api-error";
}
