import { targetOf } from "./ask-worker.ts";
import {
  type CheckRow,
  type LocalCheckRow,
  parsePr,
  type PullTimes,
  type PushRow,
  type QueueRow,
  traceOf,
} from "./core/trace.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { spellings } from "./spellings.ts";

/**
 * 1 つの PR のトレース（docs/design/console.md の「PR のトレース」）。
 * 記録の綴りは、台帳の行と大文字・小文字が違うことがあるので、区別せずに引く
 */
type Of = { repository: string; pr: number };

/** SQL の ?1 はリポジトリ、?2 は PR の番号 */
const rowsOf = (
  table: "check_results" | "local_checks" | "pr_revisions" | "pull_requests",
  columns: string,
): string =>
  `WITH RECURSIVE ${spellings("names", table)}
   SELECT ${columns} FROM names n CROSS JOIN ${table} t ON t.repository = n.repository
   WHERE lower(n.repository) = lower(?1) AND t.pr = ?2`;

/** 記録の無い PR なら null */
async function readPull(env: PortsEnv, { repository, pr }: Of): Promise<PullTimes | null> {
  const columns = `COUNT(*) AS found, MIN(t.opened_at) AS opened_at, MAX(t.merged_at) AS merged_at,
     MAX(t.closed_at) AS closed_at`;
  const row = await env.DB.prepare(rowsOf("pull_requests", columns))
    .bind(repository, pr)
    .first<PullTimes & { found: number }>();
  if (row === null || row.found === 0) return null;
  const { opened_at, merged_at, closed_at } = row;
  return { opened_at, merged_at, closed_at };
}

async function readLocalChecks(env: PortsEnv, { repository, pr }: Of): Promise<LocalCheckRow[]> {
  const columns = "t.clone, t.name, t.verdict, t.duration_ms, t.at";
  const { results } = await env.DB.prepare(rowsOf("local_checks", columns))
    .bind(repository, pr)
    .all<LocalCheckRow>();
  return results;
}

async function readPushes(env: PortsEnv, { repository, pr }: Of): Promise<PushRow[]> {
  const sql = `${rowsOf("pr_revisions", "t.sha, MIN(t.first_seen_at) AS at")} GROUP BY t.sha`;
  const { results } = await env.DB.prepare(sql).bind(repository, pr).all<PushRow>();
  return results;
}

async function readChecks(env: PortsEnv, { repository, pr }: Of): Promise<CheckRow[]> {
  const columns = "t.id, t.sha, t.name, t.conclusion, t.started_at, t.completed_at";
  const { results } = await env.DB.prepare(rowsOf("check_results", columns))
    .bind(repository, pr)
    .all<CheckRow>();
  return results;
}

/**
 * github_events には pr の索引が無い。PR のラベルの出来事は issue が NULL なので、github_events_issue
 * （repository・issue・received_at）で、PR の開いていた間だけを読む。開いた時刻が無ければ、期間を絞れないので読まない
 */
async function readQueue(
  env: PortsEnv,
  { repository, pr }: Of,
  { pull, now }: { pull: PullTimes; now: number },
): Promise<QueueRow[]> {
  if (pull.opened_at === null) return [];
  const { results } = await env.DB.prepare(
    `WITH RECURSIVE ${spellings("names", "github_events")}
     SELECT t.action, t.received_at AS at
     FROM names n CROSS JOIN github_events t ON t.repository = n.repository
     WHERE lower(n.repository) = lower(?1) AND t.issue IS NULL AND t.received_at BETWEEN ?3 AND ?4
       AND t.pr = ?2 AND t.label = 'queued' AND t.action IN ('labeled', 'unlabeled')
     ORDER BY t.received_at`,
  )
    .bind(repository, pr, pull.opened_at, pull.merged_at ?? pull.closed_at ?? now)
    .all<QueueRow>();
  return results;
}

const UNKNOWN: PullTimes = { opened_at: null, merged_at: null, closed_at: null };

export async function showTrace(
  env: PortsEnv,
  { who, account }: { who: Session; account: string },
  { query, now }: { query: URLSearchParams; now: number },
): Promise<ApiAnswer> {
  const pr = parsePr(query.get("pr"));
  if (pr === null) return refuse(400, "PR の番号（pr）は 1 以上の整数にしてください");
  const target = await targetOf(env, who, account, query.get("repository") ?? "");
  if (target === null) return refuse(400, "本体の Worker が見ていないリポジトリです");
  const { repository } = target;
  const of = { repository, pr };
  const found = await readPull(env, of);
  const pull = found ?? UNKNOWN;
  const [localChecks, pushes, checks, queue] = await Promise.all([
    readLocalChecks(env, of),
    readPushes(env, of),
    readChecks(env, of),
    readQueue(env, of, { pull, now }),
  ]);
  const spans = traceOf({ localChecks, pushes, checks, queue }, pull);
  if (found === null && spans.length === 0) return refuse(404, "この PR の記録がありません");
  // 0 にすると、費用がかからなかったと読める
  return { status: 200, body: { repository, pr, cost_usd: null, spans } };
}
