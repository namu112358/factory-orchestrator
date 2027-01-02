import { beforeD1RowidsMigration, type RowidSnapshot } from "../d1/core/d1-writes.ts";
import type { ChecksPassedRequest } from "../github/core/checks-passed.ts";
import type { ProtectionsCheckRequest } from "../github/core/protections-check.ts";
import { GithubReader, type RunStatus } from "../github/reader.ts";
import { repositoryOf, usesTrunkMergeProtection } from "../repository/repository.ts";
import { directorOf } from "../repository/scope.ts";
import { reconcileWindow } from "../slack/core/reconcile-window.ts";
import type { IssueMeta } from "../slack/core/slack.ts";
import { recheckApprovals, scheduleExpirySweeps } from "./approval-recheck.ts";
import { withBlockers } from "./blockers.ts";
import type { IssueLinks } from "./core/issue-links.ts";
import type { IssueView } from "./core/reconcile.ts";
import { askIssueFixes } from "./issue-requests.ts";
import { checkMainCi } from "./main-ci.ts";
import { githubConfig, joined, readSweep, type ReconcileEnv } from "./sweep.ts";

export { sweepIssues } from "./sweep.ts";

/** 受け箱から渡し直した数。ingest の forwardPending の答えと同じ形（reconcile は ingest を読まないので、受ける形をここに持つ） */
type ForwardCounts = { forwarded: number; failed: number; skipped: number; more: boolean };

/**
 * reconcile_runs に書く中身。swept: 台帳の Issue を含む（GitHub を読めなかった回も積む）
 */
export type ReconcileResult = {
  status: RunStatus;
  detail: string | null;
  apiCalls: number;
  issues: number | null;
  swept?: number;
  /** 毎時の人待ちのまとめが使う（GitHub を読めた回だけ） */
  issueMeta?: IssueMeta[];
  /** 管理画面の控えが使う（GitHub を読めた回だけ） */
  issueLabels?: IssueView[];
  /** 管理画面の控えが使う（GitHub を読めた回だけ） */
  issueLinks?: IssueLinks[];
};

/**
 * commit ごとの判定（マージの決まりと、付いたチェックが全部通ったか）をし直す頼み。PR を通さずに main の設定が替わったとき・
 * commit status が付いたとき・出来事を受けられなかったときも、答えが変わるため。後のほうは App の名前でしか書けないので、App の値が
 * あるときだけ積む。積めなくても突き合わせは止めない（次の回にまた積む）
 */
async function recheckCommits(env: ReconcileEnv): Promise<void> {
  const protections: ProtectionsCheckRequest = { kind: "protections-check", sha: null };
  const passed: ChecksPassedRequest = { kind: "checks-passed", sha: null };
  const bodies = [
    ...(usesTrunkMergeProtection(env) ? [protections] : []),
    ...(env.GITHUB_APP_ID ? [passed] : []),
  ];
  if (bodies.length === 0) return;
  try {
    await env.GITHUB_SYNC_QUEUE.sendBatch(bodies.map((body) => ({ body })));
  } catch (error) {
    console.error("commit ごとの判定をし直す頼みを積めませんでした", error);
  }
}

/**
 * 毎時の突き合わせ。開いている Issue の一覧を読み、見直しに積む（docs/design/director.md の「毎時の突き合わせ」）。
 * 積むのは、開いていて合図のラベルか自動で付けるラベルがある Issue（sweepIssues）と、直近 1 時間に出来事があったのに見直しの記録が
 * 無い Issue（網。readNetIssues）と、オーケストレーターの台帳に終わっていない回・解いていない
 * 人待ちがある Issue・前の見直しでオーケストレーターが進めている状態だった Issue（オーケストレーターの planSweep）。落ちた Webhook は、ここで拾う。
 * 一覧を読めた回は、前の見直しから変わっていない Issue を読み飛ばす（src/director/core/sweep-skip.ts）。
 * - 秘密の値（GITHUB_READ_TOKEN）かリポジトリの名前（GITHUB_REPOSITORY）が無ければ、GitHub を読まずに飛ばす。
 * - 一覧を最後のページまで読めなかったとき（GitHub の読みの上限に当たったときなど）も、台帳の Issue と網の Issue は見直しに積む（見直しは 1 本ずつ読む）。
 * - 一覧を読めた回だけ、土台のブランチの CI の落ちを Issue にする・通ったら閉じる（checkMainCi。自動で作った Issue が分からない
 *   回に作ると、重ねて作るため）。親を持つ開いた子から、閉じた親を開け直してよいかの確かめと、
 *   止まった会話の印を外す頼み・担当者が空の Issue に担当者を入れる頼みも積む（askIssueFixes）。
 * - 前提の番号は 1 件ずつ読むので、見直しと頼みを遅らせないよう、最後に読む（withBlockers）。
 */
export async function runReconcile(
  env: ReconcileEnv,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
): Promise<ReconcileResult> {
  const config = await githubConfig(env, fetcher);
  if ("skipped" in config) {
    return { apiCalls: 0, issues: null, status: "skipped", detail: config.skipped };
  }
  const director = directorOf(env);
  const { sweep, list, mainCiIssues, issueFixes, links, ...read } = await readSweep(
    env,
    fetcher,
    Date.now(),
  );
  const { swept, skipped } = await director.planSweep(sweep, list);
  const reader = new GithubReader(config.token, config.repository, fetcher);
  await recheckApprovals(env, reader);
  await scheduleExpirySweeps(env, Date.now());
  await recheckCommits(env);
  if (mainCiIssues !== undefined) {
    await askIssueFixes(env, issueFixes ?? []);
    await checkMainCi(env, reader, mainCiIssues, Date.now());
  }
  const detail =
    skipped > 0
      ? joined(`変わっていない Issue ${skipped} 件は読み飛ばしました`, read.detail)
      : read.detail;
  const linked = links && { issueLinks: await withBlockers(reader, links) };
  return { ...read, ...linked, detail, apiCalls: read.apiCalls + reader.calls, swept };
}

/**
 * 1 回の突き合わせ（と渡し直し）の記録を D1 の reconcile_runs に書く。前の決まりの列（prs・fixes・records）は書かない
 * （prs は NULL、fixes・records は 0。reconcile_fixes にも書かない。列と表は残す）。
 * rowids: 突き合わせの始めに読んだ表ごとの rowid の最大（1 日の書き込みの見積もりの目印。src/d1/d1-usage.ts。
 * 読めなければ null）。d1_rowids の列が無い D1（マイグレーション 0029 を当てる前に Worker を配った間）では、その列を除いて
 * 書く（目印だけを落とし、突き合わせの記録は残す）。
 */
export async function recordReconcile(
  env: Env,
  scheduledTime: number,
  startedAt: number,
  result: ReconcileResult,
  forward: ForwardCounts,
  rowids: RowidSnapshot | null = null,
): Promise<string> {
  const window = reconcileWindow(scheduledTime);
  const runId = crypto.randomUUID();
  const now = Date.now();
  const values = [
    runId,
    window,
    startedAt,
    now,
    result.status,
    result.detail,
    result.apiCalls,
    result.issues,
    forward.forwarded,
    forward.failed,
    forward.skipped,
    repositoryOf(env),
  ];
  const columns = `id, window_at, started_at, finished_at, status, detail, api_calls, issues, prs,
          fixes, records, forwarded, forward_failed, forward_skipped, repository`;
  const placeholders = "?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, ?, ?, ?, ?";
  try {
    await env.DB.prepare(
      `INSERT INTO reconcile_runs (${columns}, d1_rowids) VALUES (${placeholders}, ?)`,
    )
      .bind(...values, rowids === null ? null : JSON.stringify(rowids))
      .run();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!beforeD1RowidsMigration(message)) throw error;
    console.warn(
      "D1 にマイグレーション 0029 がまだ当たっていないので、突き合わせの記録を d1_rowids の列を除いて書きます",
    );
    await env.DB.prepare(`INSERT INTO reconcile_runs (${columns}) VALUES (${placeholders})`)
      .bind(...values)
      .run();
  }
  return runId;
}
