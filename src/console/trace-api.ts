import { targetOf } from "./ask-worker.ts";
import { totalCost } from "./core/trace-agents.ts";
import {
  capped,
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
import { rowsOf, spellings } from "./spellings.ts";
import { readRunSpans } from "./trace-runs.ts";

/**
 * 1 つの PR のトレース（docs/design/console.md の「PR のトレース」）。
 * 記録の綴りは、台帳の行と大文字・小文字が違うことがあるので、区別せずに引く
 */
type Of = { repository: string; pr: number };

type Pull = PullTimes & { issue: number | null };

/** 記録の無い PR なら null */
async function readPull(env: PortsEnv, { repository, pr }: Of): Promise<Pull | null> {
  const columns = `COUNT(*) AS found, MIN(t.opened_at) AS opened_at, MAX(t.merged_at) AS merged_at,
     MAX(t.closed_at) AS closed_at, MAX(t.issue) AS issue`;
  const row = await env.DB.prepare(rowsOf("pull_requests", columns))
    .bind(repository, pr)
    .first<Pull & { found: number }>();
  if (row === null || row.found === 0) return null;
  const { opened_at, merged_at, closed_at, issue } = row;
  return { opened_at, merged_at, closed_at, issue };
}

/** マージした PR の題を先に読む。マージの前は、作ったときの題しか無い */
async function readTitle(env: PortsEnv, { repository, pr }: Of): Promise<string | null> {
  const merged = `${rowsOf("pull_facts", "t.title")} AND t.title IS NOT NULL`;
  const created = `${rowsOf("session_pulls", "t.title")} ORDER BY t.at DESC LIMIT 1`;
  const title = (sql: string) => env.DB.prepare(sql).bind(repository, pr).first<string>("title");
  return (await title(merged)) ?? (await title(created));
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
  { pull, until }: { pull: PullTimes; until: number },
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
    .bind(repository, pr, pull.opened_at, until)
    .all<QueueRow>();
  return results;
}

/**
 * 台帳での番号。Issue のブランチでない PR（会話で進めた PR）の衝突を直す回は、PR の番号で載る（docs/design/director.md）。
 * PR の記録が無ければ、番号が Issue のものかもしれないので引かない
 */
const ledgerNumber = (found: Pull | null, pr: number): number | null =>
  found === null ? null : (found.issue ?? pr);

const UNKNOWN: Pull = { opened_at: null, merged_at: null, closed_at: null, issue: null };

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
  const until = pull.merged_at ?? pull.closed_at ?? now;
  const [title, localChecks, pushes, checks, queue, runs] = await Promise.all([
    readTitle(env, of),
    readLocalChecks(env, of),
    readPushes(env, of),
    readChecks(env, of),
    readQueue(env, of, { pull, until }),
    readRunSpans(env, of, { issue: ledgerNumber(found, pr), until }),
  ]);
  const all = traceOf({ runs, localChecks, pushes, checks, queue }, pull);
  if (found === null && all.length === 0) return refuse(404, "この PR の記録がありません");
  const { spans, dropped } = capped(all);
  const cost = totalCost(all);
  return {
    status: 200,
    body: { repository, pr, title, cost_usd: cost, dropped_spans: dropped, spans },
  };
}
