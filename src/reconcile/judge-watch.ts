import { JUDGE_CHECK_NAMES } from "../flow/core/rules.ts";
import { repositoryOf } from "../repository/repository.ts";
import { type JudgeRun, judgeNotices, LOOKBACK_MS } from "./core/judge-watch.ts";

type RunRow = Omit<JudgeRun, "ok"> & { ok: number };

/** 判定のチェックが止まっていないかの見張り（docs/design/worker.md）。毎時の仕事の終わりに、リポジトリごとに 1 回呼ぶ */
export async function watchJudges(env: Env, now: number): Promise<void> {
  for (const check of JUDGE_CHECK_NAMES) {
    const { results } = await env.DB.prepare(
      `SELECT id, pr, conclusion = 'success' AS ok, completed_at AS at FROM check_results
       WHERE repository = ? AND name = ? AND app_slug = 'github-actions' AND pr IS NOT NULL
         AND conclusion IN ('success', 'failure', 'timed_out') AND completed_at >= ?
       ORDER BY completed_at, id`,
    )
      .bind(repositoryOf(env), check, now - LOOKBACK_MS)
      .all<RunRow>();
    const runs = results.map((row) => ({ ...row, ok: row.ok === 1 }));
    for (const notice of judgeNotices(check, runs, now)) await env.SLACK_QUEUE.send(notice);
  }
}
