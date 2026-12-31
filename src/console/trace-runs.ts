import {
  attendedRun,
  type ClaimRow,
  claimedRuns,
  type EventRow,
  eventsOfPull,
  reviewsOf,
  runSpans,
  type TraceRun,
} from "./core/trace-agents.ts";
import type { MadeRow, WorkRow } from "./core/trace-share.ts";
import type { ReviewRow } from "./core/trace-subagents.ts";
import type { TraceSpan } from "./core/trace.ts";
import type { PortsEnv } from "./ports-api.ts";
import { rowsOf, spellings } from "./spellings.ts";

type Of = { repository: string; pr: number };

/** until（PR が閉じた時刻。開いていれば今）より前に頼んだ回のうち、取れたもの。閉じた後の回は、同じ Issue の次の PR の分 */
async function readClaims(
  env: PortsEnv,
  { repository, issue, until }: { repository: string; issue: number; until: number },
): Promise<ClaimRow[]> {
  const { results } = await env.DB.prepare(
    `WITH RECURSIVE ${spellings("names", "routine_claims")}, ${spellings("run_names", "runs")}
     SELECT c.run, COALESCE(c.job, r.job) AS job, c.session_id, c.received_at AS claimed_at,
       r.ended_at, r.end_kind, r.outcome
     FROM names n CROSS JOIN routine_claims c ON c.repository = n.repository AND c.issue = ?2
     LEFT JOIN runs r ON r.issue = c.issue AND r.run = c.run
       AND r.repository IN (SELECT repository FROM run_names WHERE lower(repository) = lower(?1))
     WHERE lower(n.repository) = lower(?1) AND c.claimed = 1
       AND COALESCE(r.requested_at, c.received_at) < ?3
     ORDER BY c.received_at`,
  )
    .bind(repository, issue, until)
    .all<ClaimRow>();
  return results;
}

/** 人と進めたセッションの候補。/claim を呼んだセッションは、取れなくても自動の回なので除く（session_requests と同じ） */
async function readSessions(env: PortsEnv, { repository, pr }: Of): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT session_id FROM session_pulls WHERE pr = ?2 AND lower(repository) = lower(?1)
     UNION
     SELECT session_id FROM session_works WHERE pr = ?2 AND lower(repository) = lower(?1)
     EXCEPT
     SELECT session_id FROM routine_claims WHERE session_id IS NOT NULL
     ORDER BY session_id`,
  )
    .bind(repository, pr)
    .all<{ session_id: string }>();
  return results.map((row) => row.session_id);
}

const IN_SESSIONS = "session_id IN (SELECT value FROM json_each(?1))";

/** 道具の入力とプロンプトは D1 に無いが、残してある属性も、要る 2 つだけを取り出す */
const EVENT_COLUMNS = `e.id, e.session_id, e.name, e.at, e.tool_name, e.success, e.model, e.cost_usd,
    CAST(COALESCE(e.duration_ms, json_extract(e.attributes, '$.duration_ms'), 0) AS INTEGER) AS duration_ms,
    json_extract(e.attributes, '$.agent_id') AS agent_id,
    json_extract(e.attributes, '$.parent_agent_id') AS parent_agent_id,
    (e.name = 'claude_code.subagent_completed' OR INSTR(e.attribute_keys, '"agent_id"') > 0) AS of_subagent`;

const OF_SESSIONS = `e.${IN_SESSIONS}
    AND e.name IN ('claude_code.api_request', 'claude_code.tool_result', 'claude_code.subagent_completed')`;

async function readClaimedEvents(env: PortsEnv, sessions: string[]): Promise<EventRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT ${EVENT_COLUMNS}, NULL AS basis FROM otel_events AS e
     WHERE ${OF_SESSIONS} ORDER BY e.at, e.id`,
  )
    .bind(JSON.stringify(sessions))
    .all<EventRow>();
  return results;
}

/**
 * ビューは PR の番号だけで絞ると otel_events を全部読むので、session_id で先に絞る。ビューに ID は無く、同じ時刻に終わった呼び出しが
 * 2 つあると、そのまま結べば 2 行ずつに増えるので、時刻を重ねずに取り出してから戻す（割り当てと根拠は session_id と時刻だけで決まる）
 */
async function readAttendedEvents(
  env: PortsEnv,
  sessions: string[],
  { repository, pr }: Of,
): Promise<EventRow[]> {
  const { results } = await env.DB.prepare(
    `WITH mine AS MATERIALIZED (
       SELECT DISTINCT session_id, at, basis FROM session_requests
       WHERE ${IN_SESSIONS} AND pr = ?3 AND lower(repository) = lower(?2))
     SELECT ${EVENT_COLUMNS}, m.basis FROM otel_events AS e
     LEFT JOIN mine AS m
       ON m.session_id = e.session_id AND m.at = e.at AND e.name = 'claude_code.api_request'
     WHERE ${OF_SESSIONS} AND (e.name <> 'claude_code.api_request' OR m.at IS NOT NULL)
     ORDER BY e.at, e.id`,
  )
    .bind(JSON.stringify(sessions), repository, pr)
    .all<EventRow>();
  return results;
}

const readBySession = async <T>(env: PortsEnv, table: string, sessions: string[]): Promise<T[]> => {
  const { results } = await env.DB.prepare(
    `SELECT session_id, at, repository, pr FROM ${table} WHERE ${IN_SESSIONS} ORDER BY at`,
  )
    .bind(JSON.stringify(sessions))
    .all<T>();
  return results;
};

async function readReviews(env: PortsEnv, { repository, pr }: Of): Promise<ReviewRow[]> {
  const sql = `${rowsOf("local_findings", "t.verdict, t.at")} AND t.kind = 'review' AND t.name <> 'self-review'`;
  const { results } = await env.DB.prepare(sql).bind(repository, pr).all<ReviewRow>();
  return results;
}

/** all は、PR で分ける前の出来事（API の呼び出しだけは、読むときに分けてある） */
type Found = { runs: TraceRun[]; events: EventRow[]; all: EventRow[] };

async function readAttended(env: PortsEnv, of: Of): Promise<Found> {
  const sessions = await readSessions(env, of);
  if (sessions.length === 0) return { runs: [], events: [], all: [] };
  const [all, works, pulls] = await Promise.all([
    readAttendedEvents(env, sessions, of),
    readBySession<WorkRow>(env, "session_works", sessions),
    readBySession<MadeRow>(env, "session_pulls", sessions),
  ]);
  return { runs: sessions.map(attendedRun), events: eventsOfPull(all, { works, pulls }, of), all };
}

async function readClaimed(
  env: PortsEnv,
  asked: { repository: string; issue: number | null; until: number },
): Promise<Found> {
  const { repository, issue, until } = asked;
  if (issue === null) return { runs: [], events: [], all: [] };
  const runs = claimedRuns(await readClaims(env, { repository, issue, until }));
  const sessions = runs.flatMap((run) => (run.session_id === null ? [] : [run.session_id]));
  const all = sessions.length === 0 ? [] : await readClaimedEvents(env, sessions);
  return { runs, events: all, all };
}

/** 自動の回と、人と進めた分の両方がある PR では、両方を返す */
export async function readRunSpans(
  env: PortsEnv,
  of: Of,
  { issue, until }: { issue: number | null; until: number },
): Promise<TraceSpan[]> {
  const [claimed, attended, records] = await Promise.all([
    readClaimed(env, { repository: of.repository, issue, until }),
    readAttended(env, of),
    readReviews(env, of),
  ]);
  const reviews = reviewsOf([...claimed.all, ...attended.all], records);
  return [claimed, attended].flatMap(({ runs, events }) => runSpans(runs, events, reviews));
}
