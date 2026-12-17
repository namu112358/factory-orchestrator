import { beforeD1RowidsMigration, type RowidSnapshot } from "./core/d1-writes.ts";
import { reconcileWindow } from "./core/reconcile.ts";
import type { IssueMeta } from "./core/slack.ts";
import { DIRECTOR_NAME } from "./director.ts";
import type { ForwardResult } from "./forward.ts";
import { repositoryOf } from "./repository.ts";
import { githubConfig, readSweep, type ReconcileEnv, type RunStatus } from "./sweep.ts";

export { MAX_ISSUE_PAGES, readNetIssues, sweepIssues, type ReconcileEnv } from "./sweep.ts";

/**
 * 1 回の突き合わせの答え（reconcile_runs に書く中身）。issues: 読んだ開いている Issue の数・swept: 見直しに積んだ Issue の数
 * （台帳の Issue を含む。GitHub を読めなかった回も積む）
 */
export type ReconcileResult = {
  status: RunStatus;
  detail: string | null;
  apiCalls: number;
  issues: number | null;
  swept?: number;
  /** 開いている Issue の題・担当者・作った人（毎時の人待ちのまとめが使う。Issue #71。GitHub を読めた回だけ） */
  issueMeta?: IssueMeta[];
};

/**
 * 毎時の突き合わせ。開いている Issue の一覧を読み、見直しに積む（docs/director.md の「毎時の突き合わせ」）。
 * 積むのは、開いていて合図のラベルか係が書くラベルがある Issue（sweepIssues）と、直近 1 時間に出来事があったのに見直しの記録が
 * 無い Issue（網。readNetIssues。Issue #202）と、指揮の台帳に終わっていない回・解いていない
 * 人待ちがある Issue・前の見直しで係が進めている状態だった Issue（指揮の planSweep）。落ちた Webhook は、ここで拾う。
 * - 秘密の値（GITHUB_READ_TOKEN）かリポジトリの名前（GITHUB_REPOSITORY）が無ければ、GitHub を読まずに飛ばす。
 * - 一覧を読めなかった・上限に当たったときも、台帳の Issue と網の Issue は見直しに積む（見直しは 1 本ずつ読む）。
 */
export async function runReconcile(
  env: ReconcileEnv,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
): Promise<ReconcileResult> {
  const config = githubConfig(env);
  if ("skipped" in config) {
    return { apiCalls: 0, issues: null, status: "skipped", detail: config.skipped };
  }
  const director = env.DIRECTOR.getByName(DIRECTOR_NAME);
  const { sweep, ...read } = await readSweep(env, fetcher, Date.now());
  const swept = await director.planSweep(sweep);
  return { ...read, swept };
}

/**
 * 1 回の突き合わせ（と渡し直し）の記録を D1 の reconcile_runs に書く。前の決まりの列（prs・fixes・records）は書かない
 * （prs は NULL、fixes・records は 0。reconcile_fixes にも書かない。列と表は残す）。
 * rowids: 突き合わせの始めに読んだ表ごとの rowid の最大（1 日の書き込みの見積もりの目印。Issue #271。src/d1-usage.ts。
 * 読めなければ null）。d1_rowids の列が無い D1（マイグレーション 0029 を当てる前に Worker を配った間）では、その列を除いて
 * 書く（目印だけを落とし、突き合わせの記録は残す）。
 */
export async function recordReconcile(
  env: Env,
  scheduledTime: number,
  startedAt: number,
  result: ReconcileResult,
  forward: ForwardResult,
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
