import { GithubApiError, GithubReader } from "../github/reader.ts";
import { namingOf } from "../repository/naming.ts";
import { repositoryOf } from "../repository/repository.ts";
import {
  hasPreToolUseHook,
  hookNotices,
  type HookRun,
  LOOKBACK_MS,
  SETTLE_MS,
} from "./core/hook-watch.ts";
import { githubConfig, type ReconcileEnv } from "./sweep.ts";

const REGISTERED = "claude_code.hook_registered";

/**
 * フックはセッションの始めに登録されるので、回を取った時刻までの記録で足りる。セッションの記録を終わりまで読むと、毎時、
 * 直近 30 日の回のほとんどの記録を読むことになる。セッションと Worker の時計のずれの分だけ、後ろも読む
 */
const CLOCK_SKEW_MS = 5 * 60_000;

type RunRow = Omit<HookRun, "loaded"> & { loaded: number | null };

/**
 * 取れた回と、その回を起動した口・フックの登録。
 * 起動したかもしれない口が 2 つ以上あれば、別の口の名前で知らせないよう、口を分からないとする。
 * otel_events はリポジトリで絞らない（登録は /claim より前に届き、別のリポジトリの記録に入ることがある）
 */
async function readRuns(env: ReconcileEnv, now: number): Promise<HookRun[]> {
  const { results } = await env.DB.prepare(
    `WITH claimed AS (
       SELECT issue, run, session_id, MIN(received_at) AS at FROM routine_claims
       WHERE repository = ?1 AND claimed = 1 AND session_id IS NOT NULL
         AND received_at >= ?2 AND received_at <= ?3
       GROUP BY issue, run, session_id
     )
     SELECT c.issue, c.run, c.at,
       (SELECT CASE WHEN COUNT(DISTINCT f.port) = 1 THEN MIN(f.port) END
        FROM routine_fire_attempts AS f
        WHERE f.repository = ?1 AND f.issue = c.issue AND f.run = c.run
          AND (f.result IS NULL OR f.result IN ('fired', 'error'))) AS port,
       (SELECT MAX(json_extract(e.attributes, '$.hook_source') = 'projectSettings'
          AND json_extract(e.attributes, '$.hook_event') IS 'PreToolUse')
        FROM otel_events AS e
        WHERE e.session_id = c.session_id AND e.at <= c.at + ?4 AND e.name = ?5
          AND json_extract(e.attributes, '$.hook_source') IS NOT NULL) AS loaded
     FROM claimed AS c ORDER BY c.at, c.issue, c.run`,
  )
    .bind(repositoryOf(env), now - LOOKBACK_MS, now - SETTLE_MS, CLOCK_SKEW_MS, REGISTERED)
    .all<RunRow>();
  return results.map((row) => ({ ...row, loaded: row.loaded === null ? null : row.loaded === 1 }));
}

/**
 * リポジトリの設定のフックの記録が、どこかのリポジトリの直近の回に 1 件でもあるか。無ければ、出所の名前が見立てと違うのかも
 * しれず、動いていないとは言えない。otel_events には名前の索引が無いので、表の全体でなく、取れた回のセッションから引く
 */
async function everLoaded(env: ReconcileEnv, now: number): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS found FROM routine_claims AS c
     JOIN otel_events AS e ON e.session_id = c.session_id AND e.at <= c.received_at + ?2
     WHERE c.claimed = 1 AND c.received_at >= ?1 AND e.name = ?3
       AND json_extract(e.attributes, '$.hook_source') = 'projectSettings'
     LIMIT 1`,
  )
    .bind(now - LOOKBACK_MS, CLOCK_SKEW_MS, REGISTERED)
    .first();
  return row !== null;
}

/** 土台のブランチの設定に、PreToolUse のフックがあるか。読めなければ false（次の毎時の仕事が読み直す） */
async function expectsHooks(env: ReconcileEnv, fetcher: typeof fetch): Promise<boolean> {
  const config = await githubConfig(env, fetcher);
  if ("skipped" in config) return false;
  const reader = new GithubReader(config.token, config.repository, fetcher);
  try {
    const { data } = await reader.client.request("GET /repos/{owner}/{repo}/contents/{path}", {
      ...reader.repository,
      path: ".claude/settings.json",
      ref: namingOf(env).baseBranch,
      mediaType: { format: "raw" },
    });
    const text: unknown = data;
    return typeof text === "string" && hasPreToolUseHook(text);
  } catch (error) {
    if (!(error instanceof GithubApiError)) throw error;
    if (error.status !== 404)
      console.error("リポジトリのフックの設定を読めませんでした", error.message);
    return false;
  }
}

/** AI の回でリポジトリのフックが動いているかの見張り（docs/design/worker.md）。毎時の仕事の終わりに、リポジトリごとに 1 回呼ぶ */
export async function watchHooks(
  env: ReconcileEnv,
  now: number,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
): Promise<void> {
  const { stops, recoveries } = hookNotices(await readRuns(env, now), now);
  for (const notice of recoveries) await env.SLACK_QUEUE.send(notice);
  if (stops.length === 0 || !(await everLoaded(env, now))) return;
  if (!(await expectsHooks(env, fetcher))) return;
  for (const notice of stops) await env.SLACK_QUEUE.send(notice);
}
