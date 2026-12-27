import { type Deploy, deployDays, nextDayAt, type RunPoint, WINDOW_DAYS } from "./core/deploys.ts";
import { MINE, mineOf, readLedger } from "./ledger.ts";
import type { ApiAnswer, PortsEnv } from "./ports-api.ts";
import type { Session } from "./session.ts";

const DAY = 24 * 60 * 60 * 1000;
const DAYS = 30;

async function readDeploys(env: PortsEnv, account: string): Promise<Deploy[]> {
  const table = await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE name = 'deploys'").first();
  // マイグレーションを当てる前
  if (table === null) return [];
  // D1 を共有する別の Worker の配布は、このアカウントのリポジトリに効かない
  const { results } = await env.DB.prepare(
    `SELECT d.deployed_at AS at, d.version, d.sha, d.guides
     FROM deploys AS d
     JOIN worker_status AS s ON s.account = ? AND d.worker = json_extract(s.facts, '$.url')
     ORDER BY d.deployed_at`,
  )
    .bind(account)
    .all<Deploy>();
  return results;
}

type RunRow = Omit<RunPoint, "stopped"> & { stopped: number };

/**
 * 終わった自動の回。渡した手順書が分かるように、終わった時刻ではなく、受け取った時刻に置く。
 * 起動を試していない回（「見るだけ」のリポジトリ）と superseded（人が止めた・終わりの知らせが届かなかった）の回は、数えない
 */
async function readRuns(
  env: PortsEnv,
  who: Session,
  account: string,
  since: number,
): Promise<RunPoint[]> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM (
       SELECT COALESCE(c.claimed_at, c.fired_at, c.requested_at, c.ended_at) AS at,
         c.end_kind <> 'done' AS stopped,
         CASE WHEN c.job = 'implement' AND c.end_kind = 'done'
           THEN (c.ended_at - c.claimed_at) / 60000.0 END AS minutes,
         CASE WHEN c.job = 'implement' AND c.end_kind = 'done' AND c.api_requests > 0
           THEN c.cost_usd END AS cost
       FROM run_costs AS c
       WHERE c.end_kind IN ('done', 'expired', 'fire-failed')
         AND (c.claimed_at IS NOT NULL OR c.fired_at IS NOT NULL OR c.fire_failures > 0)
         AND lower(c.repository) IN (SELECT lower(r.repository) FROM repositories r WHERE ${MINE})
     ) WHERE at >= ?4 ORDER BY at`,
  )
    .bind(...mineOf(who, account), since)
    .all<RunRow>();
  return results.map((row) => ({ ...row, stopped: row.stopped === 1 }));
}

/**
 * まだ終わっていない回のうち、いちばん早く受け取った時刻。ここから後は、早く終わった回だけが先にそろい、短く見えるので比べない。
 * 1 日より前のものは、終わりの記録が抜けた行なので待たない（回の期限は数時間）
 */
async function readRunning(
  env: PortsEnv,
  who: Session,
  account: string,
  now: number,
): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT MIN(COALESCE(c.claimed_at, c.fired_at)) AS at FROM runs AS c
     WHERE c.end_kind IS NULL AND COALESCE(c.claimed_at, c.fired_at) >= ?4
       AND lower(c.repository) IN (SELECT lower(r.repository) FROM repositories r WHERE ${MINE})`,
  )
    .bind(...mineOf(who, account), now - DAY)
    .first<{ at: number | null }>();
  return row?.at ?? now;
}

/** 配布の前後（docs/design/console.md） */
export async function showDeploys(
  env: PortsEnv,
  who: Session,
  account: string,
  now: number,
): Promise<ApiAnswer> {
  const since = now - (DAYS + WINDOW_DAYS) * DAY;
  const [deploys, runs, running, ledger] = await Promise.all([
    readDeploys(env, account),
    readRuns(env, who, account, since),
    readRunning(env, who, account, now),
    readLedger(env, who, account, since),
  ]);
  const pulls = ledger
    .filter(({ driver }) => driver === "auto")
    .map(({ merged_at, reverted, caused_fix, settled }) => ({
      at: merged_at,
      troubled: reverted || caused_fix,
      settled,
    }));
  const until = nextDayAt(now);
  const from = until - DAYS * DAY;
  const shown = ({ at }: { at: number }): boolean => at >= from;
  return {
    status: 200,
    body: {
      from,
      until,
      now,
      window_days: WINDOW_DAYS,
      days: deployDays(deploys, { runs: runs.filter(({ at }) => at < running), pulls }, from),
      runs: runs.filter(shown),
      pulls: pulls.filter(shown),
    },
  };
}
