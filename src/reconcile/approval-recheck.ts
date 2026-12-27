import { approvalRechecks } from "../github/core/approval-check.ts";
import { GithubApiError, type GithubReader } from "../github/reader.ts";
import { chosenMergeMode } from "../repository/repository.ts";
import type { ReconcileEnv } from "./sweep.ts";

const PER_PAGE = 100;
const MAX_PAGES = 10;

/** 1 ページぶんを積む。続きのページがあり得れば true */
async function enqueuePage(
  env: ReconcileEnv,
  reader: GithubReader,
  page: number,
): Promise<boolean> {
  const { data } = await reader.client.request("GET /repos/{owner}/{repo}/pulls", {
    ...reader.repository,
    state: "open",
    per_page: PER_PAGE,
    page,
  });
  const requests = approvalRechecks(data);
  if (requests === null) throw new Error("PR の一覧の形が違う");
  if (requests.length > 0)
    await env.GITHUB_SYNC_QUEUE.sendBatch(requests.map((body) => ({ body })));
  return requests.length === PER_PAGE;
}

/**
 * 開いている PR の承認の要否を、毎時判定し直す頼みを積む。Merge Mode を替えたときと、出来事を受けられなかったとき（影・止め札の間、
 * キューに積めなかったとき）は、PR に何も起きなくても答えが変わるため。読めなくても突き合わせは止めない（次の回にまた読む）
 */
export async function recheckApprovals(env: ReconcileEnv, reader: GithubReader): Promise<void> {
  if (chosenMergeMode(env) === undefined) return;
  try {
    let page = 1;
    while (page <= MAX_PAGES && (await enqueuePage(env, reader, page))) page++;
    if (page > MAX_PAGES)
      console.error("開いている PR が多く、残りを判定し直していません", MAX_PAGES * PER_PAGE);
  } catch (error) {
    const reason = error instanceof GithubApiError ? error.message : error;
    console.error("承認の要否を判定し直せませんでした", reason);
  }
}
