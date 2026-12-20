import { GithubApiError, GithubReader } from "../github/reader.ts";
/**
 * 落とした Webhook を数える。指揮が書けない状態から戻ったときに、リポジトリの Webhook（`docs/runbooks/setup.md` の
 * 「GitHub の Webhook を置く」で置くもの。GitHub App ではない）の配達の一覧を読み、書けなくなった時刻以降の失敗した配達を数える。
 * トークンは GITHUB_READ_TOKEN（リポジトリの Webhooks の read の権限が要る。無ければ「読めない（権限が無い）」）。
 * 判定（Webhook の選び方・数え方）は src/reconcile/core/catch-up.ts。読めなくても例外にしない。
 */
import {
  countFailedDeliveries,
  deliveryFailureOf,
  findHookId,
  MAX_DELIVERY_PAGES,
  type DeliveryCount,
} from "./core/catch-up.ts";
import { githubConfig, type ReconcileEnv } from "./sweep.ts";

/** 配達の一覧の次のページの位置（`Link` の rel="next" の URL の cursor） */
function cursorOf(next: string | null): string | null {
  if (next === null) return null;
  try {
    return new URL(next).searchParams.get("cursor");
  } catch {
    return null;
  }
}

/**
 * since 以降に、受け口へ送る Webhook の配達のうち、2xx でなかったものを数える。
 * 新しい順に読み、since より前の配達に出たら止める（MAX_DELIVERY_PAGES ページまで。読み切れなければ complete: false）
 */
export async function countDroppedDeliveries(
  env: ReconcileEnv,
  fetcher: typeof fetch,
  since: number,
): Promise<DeliveryCount> {
  const config = await githubConfig(env, fetcher);
  if ("skipped" in config) return { failed: null, complete: false, reason: "no-token" };
  const reader = new GithubReader(config.token, config.repository, fetcher);
  try {
    const found = findHookId(await reader.get("/hooks?per_page=100"));
    if ("failure" in found) return { failed: null, complete: false, reason: found.failure };
    let failed = 0;
    let cursor: string | null = null;
    for (let page = 1; page <= MAX_DELIVERY_PAGES; page++) {
      const query: string = cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`;
      const { json, next } = await reader.getWithLink(
        `/hooks/${found.id}/deliveries?per_page=100${query}`,
      );
      const counted = countFailedDeliveries(json, since);
      failed += counted.failed;
      cursor = cursorOf(next);
      if (counted.reachedSince || cursor === null) return { failed, complete: true, reason: null };
    }
    return { failed, complete: false, reason: null };
  } catch (error) {
    if (!(error instanceof GithubApiError)) {
      console.error("Webhook の配達の一覧を読めませんでした", error);
      return { failed: null, complete: false, reason: "api-error" };
    }
    console.warn("Webhook の配達の一覧を読めませんでした", error.message);
    const reason = error.status === null ? "api-error" : deliveryFailureOf(error.status);
    return { failed: null, complete: false, reason };
  }
}
