import { appJwt } from "../github/read-token.ts";
import { GithubApiError, GithubReader } from "../github/reader.ts";
/**
 * 落とした Webhook を数える。オーケストレーターが書けない状態から戻ったときに、受け口へ送る Webhook の配達の一覧を読み、書けなくなった時刻以降の
 * 失敗した配達を数える。読むのは、リポジトリの Webhook（`docs/runbooks/setup.md` の「GitHub の Webhook を置く」で置くもの）が
 * 1 つあればその配達、無い（または一覧の権限が無い）ときは、受け口を指す GitHub App の Webhook の配達（このリポジトリの分だけ）。
 * リポジトリの一覧は GITHUB_READ_TOKEN か App のインストールのトークン（Webhooks の read が要る）で、App の配達は App の JWT で読む。
 * 判定（Webhook の選び方・数え方）は src/reconcile/core/catch-up.ts。読めなくても例外にしない。
 */
import {
  appHookIsIngest,
  countFailedDeliveries,
  deliveryFailureOf,
  findHookId,
  MAX_DELIVERY_PAGES,
  repositoryIdOf,
  type DeliveryCount,
  type DeliveryReadFailure,
} from "./core/catch-up.ts";
import { githubConfig, type ReconcileEnv } from "./sweep.ts";

/** Octokit の次のページの読み方と同じく、`Link` に rel="next" があれば続きがある */
const hasNextPage = (link: string | undefined): boolean => (link ?? "").includes('rel="next"');

type DeliveryPages = AsyncIterable<{ data: unknown; headers: { link?: string | undefined } }>;

/** 配達を、新しい順に MAX_DELIVERY_PAGES ページまで読んで数える。repositoryId を渡すと、そのリポジトリの配達だけを数える */
async function countPages(
  pages: DeliveryPages,
  since: number,
  repositoryId?: number,
): Promise<{ failed: number; complete: boolean }> {
  let failed = 0;
  let page = 0;
  for await (const { data, headers } of pages) {
    const counted = countFailedDeliveries(data, since, repositoryId);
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

const unreadable = (reason: DeliveryReadFailure): DeliveryCount => ({
  failed: null,
  complete: false,
  reason,
});

/** リポジトリの受け口の Webhook を探す。見つかれば、その配達を数える */
async function countRepositoryHook(
  reader: GithubReader,
  since: number,
): Promise<DeliveryCount | { fallback: "not-found" | "forbidden" }> {
  let hookId: number;
  try {
    const hooks = await reader.client.request("GET /repos/{owner}/{repo}/hooks", {
      ...reader.repository,
      per_page: 100,
    });
    const found = findHookId(hooks.data);
    if ("failure" in found)
      return found.failure === "ambiguous"
        ? unreadable(found.failure)
        : { fallback: found.failure };
    hookId = found.id;
  } catch (error) {
    const reason = failureOf(error);
    return reason === "forbidden" ? { fallback: reason } : unreadable(reason);
  }
  try {
    const pages = reader.client.paginate.iterator(
      "GET /repos/{owner}/{repo}/hooks/{hook_id}/deliveries",
      { ...reader.repository, hook_id: hookId, per_page: 100 },
    );
    return { ...(await countPages(pages, since)), reason: null };
  } catch (error) {
    return unreadable(failureOf(error));
  }
}

/** App の Webhook が受け口を指しているか。404 のほかの失敗は投げる */
async function appHookReachesIngest(app: GithubReader): Promise<boolean> {
  try {
    const config = await app.client.request("GET /app/hook/config");
    return appHookIsIngest(config.data);
  } catch (error) {
    // リポジトリの hooks と違い、App の JWT で読むこの口の 404 は、権限でなく、App に Webhook が無いこと
    if (error instanceof GithubApiError && error.status === 404) return false;
    throw error;
  }
}

/**
 * App の Webhook が受け口を指していれば、その配達のうち、このリポジトリの分を数える。
 * App の値が無い・鍵を読めない・App に Webhook が無い・受け口を指していなければ null
 */
async function countAppHook(
  env: ReconcileEnv,
  reader: GithubReader,
  fetcher: typeof fetch,
  since: number,
): Promise<DeliveryCount | null> {
  const jwt = await appJwt(env);
  if (jwt === null) return null;
  const app = new GithubReader(
    jwt,
    `${reader.repository.owner}/${reader.repository.repo}`,
    fetcher,
  );
  try {
    if (!(await appHookReachesIngest(app))) return null;
    const repository = await reader.client.request("GET /repos/{owner}/{repo}", reader.repository);
    const repositoryId = repositoryIdOf(repository.data);
    if (repositoryId === null) return unreadable("api-error");
    const pages = app.client.paginate.iterator("GET /app/hook/deliveries", { per_page: 100 });
    return { ...(await countPages(pages, since, repositoryId)), reason: null };
  } catch (error) {
    return unreadable(failureOf(error));
  }
}

/**
 * since 以降に、受け口へ送る Webhook の配達のうち、2xx でなかったものを数える。
 * 新しい順に読み、since より前の配達に出たら止める（MAX_DELIVERY_PAGES ページまで。読み切れなければ complete: false）。
 * リポジトリの Webhook があれば App は読まない（寄せる途中で両方ある間に、二重に数えない）
 */
export async function countDroppedDeliveries(
  env: ReconcileEnv,
  fetcher: typeof fetch,
  since: number,
): Promise<DeliveryCount> {
  const config = await githubConfig(env, fetcher);
  if ("skipped" in config) return unreadable("no-token");
  const reader = new GithubReader(config.token, config.repository, fetcher);
  const counted = await countRepositoryHook(reader, since);
  if (!("fallback" in counted)) return counted;
  return (await countAppHook(env, reader, fetcher, since)) ?? unreadable(counted.fallback);
}
