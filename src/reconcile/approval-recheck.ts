import { isShadow } from "../director/contract.ts";
import {
  type ApprovalSweepRequest,
  approvalRechecks,
  EXPIRY_SWEEP_WINDOW_MS,
  expirySweepDelays,
  isApprovalSweepRequest,
} from "../github/core/approval-check.ts";
import { GithubApiError, GithubReader } from "../github/reader.ts";
import { checksApproval, repositoryOf } from "../repository/repository.ts";
import { directorOf } from "../repository/scope.ts";
import { githubConfig, type ReconcileEnv } from "./sweep.ts";

const PER_PAGE = 100;
const MAX_PAGES = 10;
const SWEEP: ApprovalSweepRequest = { kind: "approval-sweep" };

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
 * 開いている PR の承認の要否を判定し直す頼みを積む。毎時と、`POST /recheck` の後に呼ぶ。承認の取り消しと Merge Mode の変更、
 * 出来事を受けられなかったとき（影・止め札の間、キューに積めなかったとき）は、PR に何も起きなくても答えが変わるため。
 * 読めなくても呼んだ側は止めない（次の毎時にまた読む）
 */
export async function recheckApprovals(env: ReconcileEnv, reader: GithubReader): Promise<void> {
  if (!checksApproval(env)) return;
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

/**
 * 間もなく切れる承認の期限の直後に届くように、判定し直しを積む。毎時に呼ぶ。届いたときの D1 の今の姿で判定するので、
 * その前に取り消されていても困らない。積めなくても突き合わせは止めない（期限の後の毎時の判定し直しが拾う）
 */
export async function scheduleExpirySweeps(env: ReconcileEnv, now: number): Promise<void> {
  if (!checksApproval(env)) return;
  try {
    const { results } = await env.DB.prepare(
      `SELECT expires_at FROM policy_approvals
       WHERE repository = ?1 AND revoked_at IS NULL AND expires_at > ?2 AND expires_at <= ?3`,
    )
      .bind(repositoryOf(env).toLowerCase(), now, now + EXPIRY_SWEEP_WINDOW_MS)
      .all<{ expires_at: number }>();
    const delays = expirySweepDelays(
      results.map((row) => row.expires_at),
      now,
    );
    if (delays.length > 0)
      await env.GITHUB_SYNC_QUEUE.sendBatch(
        delays.map((delaySeconds) => ({ body: SWEEP, delaySeconds })),
      );
  } catch (error) {
    console.error("承認の期限の判定し直しを積めませんでした", error);
  }
}

/** 判定し直す頼みを受けたら true。読めなくても受け直さない（毎時の判定し直しが拾う） */
export async function handleApprovalSweep(
  message: Message<unknown>,
  env: ReconcileEnv,
): Promise<boolean> {
  if (!isApprovalSweepRequest(message.body)) return false;
  if (!isShadow(env.DIRECTOR_MODE)) await sweepNow(env);
  message.ack();
  return true;
}

async function sweepNow(env: ReconcileEnv): Promise<void> {
  try {
    const config = await githubConfig(env, fetch);
    if ("skipped" in config) {
      console.error("承認の要否を判定し直しませんでした", config.skipped);
      return;
    }
    await recheckApprovals(env, new GithubReader(config.token, config.repository, fetch));
  } catch (error) {
    console.error("承認の要否を判定し直せませんでした", error);
  }
}

/** 承認の取り消しか「レビューする対象」の変更の、いちばん新しい時刻 */
const lastChange = (env: ReconcileEnv): Promise<number | null> =>
  env.DB.prepare(
    `SELECT MAX(at) AS at FROM (
       SELECT MAX(revoked_at) AS at FROM policy_approvals WHERE repository = ?1
       UNION ALL
       SELECT MAX(changed_at) FROM review_target_changes WHERE lower(repository) = ?1
     )`,
  )
    .bind(repositoryOf(env).toLowerCase())
    .first<number>("at");

/**
 * POST /recheck: 管理画面で承認を取り消したか「レビューする対象」を替えた後に、判定し直しを積む（docs/design/worker.md の「承認の要否のチェック」）。
 * 鍵が無いので、要求の中身は読まず、D1 に残った変更 1 つにつき 1 回だけ積む
 */
export async function handleRecheck(env: ReconcileEnv): Promise<Response> {
  if (isShadow(env.DIRECTOR_MODE) || !checksApproval(env)) return Response.json({ queued: false });
  try {
    const at = await lastChange(env);
    const queued = at !== null && (await directorOf(env).takeChange("approval", at));
    if (queued) await env.GITHUB_SYNC_QUEUE.sendBatch([{ body: SWEEP }]);
    return Response.json({ queued });
  } catch (error) {
    console.error("承認の要否を判定し直す頼みを積めませんでした", error);
    return Response.json({ error: "積めませんでした" }, { status: 503 });
  }
}
