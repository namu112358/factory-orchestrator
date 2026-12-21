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
  type DeliveryReadFailure,
} from "./core/catch-up.ts";
import { githubConfig, type ReconcileEnv } from "./sweep.ts";

/** Octokit の次のページの読み方と同じく、`Link` に rel="next" があれば続きがある */
const hasNextPage = (link: string | undefined): boolean => (link ?? "").includes('rel="next"');

/** 受け口の Webhook の配達を、新しい順に MAX_DELIVERY_PAGES ページまで読んで数える */
async function countPages(
  reader: GithubReader,
  hookId: number,
  since: number,
): Promise<{ failed: number; complete: boolean }> {
  let failed = 0;
  let page = 0;
  const pages = reader.client.paginate.iterator(
    "GET /repos/{owner}/{repo}/hooks/{hook_id}/deliveries",
    { ...reader.repository, hook_id: hookId, per_page: 100 },
  );
  for await (const { data, headers } of pages) {
    const counted = countFailedDeliveries(data, since);
    failed += counted.failed;
    page++;
    if (counted.reachedSince) break;
    if (page === MAX_DELIVERY_PAGES) return { failed, complete: !hasNextPage(headers.link) };
  }
  return { failed, complete: true };
}

/** 読めなかった理由。GitHub の答えでない誤りは api-error */
function failureOf(error: unknown): DeliveryReadFailure {
  if (!(error instanceof GithubApiError)) {
    console.error("Webhook の配達の一覧を読めませんでした", error);
    return "api-error";
  }
  console.warn("Webhook の配達の一覧を読めませんでした", error.message);
  return error.status === null ? "api-error" : deliveryFailureOf(error.status);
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
    const hooks = await reader.client.request("GET /repos/{owner}/{repo}/hooks", {
      ...reader.repository,
      per_page: 100,
    });
    const found = findHookId(hooks.data);
    if ("failure" in found) return { failed: null, complete: false, reason: found.failure };
    return { ...(await countPages(reader, found.id, since)), reason: null };
  } catch (error) {
    return { failed: null, complete: false, reason: failureOf(error) };
  }
}
