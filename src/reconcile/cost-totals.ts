import { nextTotalsUntil } from "./core/cost-totals.ts";

/**
 * 受けた日 1 日分の記録を otel_totals に足す。PR への割り当ては残さず、読むときに決め直せるよう、API の呼び出しを、直前の作業と
 * 直前の PR が同じものどうしでまとめる（後から作った PR にも結べる。docs/design/records.md の「利用記録の合計」）。
 * received_at に索引が無いので、表の全部を読むのは day の 1 回だけにし、後は ID で引く
 */
const ADD_DAY = `
WITH day AS MATERIALIZED (
  SELECT id FROM otel_events
  WHERE received_at >= ?1 AND received_at < ?2 AND (SELECT until FROM otel_totals_until) = ?1
),
-- 回のリポジトリは記録のものと違うことがあるので、queries/cost-by-model.sql と同じく、セッションを結ぶ回の側で探す
homes AS MATERIALIZED (
  SELECT session_id, repository FROM sessions
  UNION SELECT session_id, repository FROM routine_claims WHERE session_id IS NOT NULL
),
found AS (
  SELECT DISTINCT e.id, a.repository
  FROM day AS d
  CROSS JOIN otel_events AS e ON e.id = d.id
  CROSS JOIN homes AS h ON h.session_id = e.session_id
  CROSS JOIN local_activities AS a ON a.repository = h.repository AND a.kind = 'bash'
    AND a.id = json_extract(e.attributes, '$.tool_use_id')
  WHERE e.name = 'claude_code.tool_result'
  ORDER BY 1, 2
),
recorded AS MATERIALIZED (SELECT id, json_group_array(repository) AS repositories FROM found GROUP BY id),
-- LEFT JOIN にすると索引なしで総当たりになるので、結べない記録を足して、ID で引く側にそろえる
marked AS (
  SELECT id, repositories FROM recorded
  UNION ALL SELECT id, NULL FROM day WHERE id NOT IN (SELECT id FROM recorded)
),
events AS (
  SELECT e.*,
    json_extract(e.attributes, '$.agent_id') AS agent_id,
    json_extract(e.attributes, '$."agent.name"') AS agent_name,
    INSTR(e.attribute_keys, '"agent_id"') > 0 AS of_subagent,
    m.repositories AS recorded_in,
    CASE WHEN e.name = 'claude_code.api_request' THEN
      (SELECT MAX(w.at) FROM session_works AS w WHERE w.session_id = e.session_id AND w.at <= e.at) END AS after_work,
    CASE WHEN e.name = 'claude_code.api_request' THEN
      (SELECT MAX(p.at) FROM session_pulls AS p WHERE p.session_id = e.session_id AND p.at < e.at) END AS after_pull
  FROM marked AS m
  CROSS JOIN otel_events AS e ON e.id = m.id
)
INSERT INTO otel_totals
  (received_day, day, repository, session_id, ccr_session_id, issue, run, name, model,
   agent_id, agent_name, of_subagent, recorded_in, events, failures,
   input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd, first_at, last_at)
SELECT
  received_at - received_at % 86400000, at - at % 86400000,
  repository, session_id, ccr_session_id, issue, run, name, model,
  agent_id, agent_name, of_subagent, recorded_in,
  COUNT(*), COALESCE(SUM(name = 'claude_code.tool_result' AND success = 0), 0),
  SUM(input_tokens), SUM(output_tokens), SUM(cache_read_tokens), SUM(cache_creation_tokens), SUM(cost_usd),
  MIN(at), MAX(at)
FROM events
GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, after_work, after_pull`;

/**
 * 30 日たった利用記録の合計を、受けた日の 1 日分だけ進める。足す文と境目を進める文は 1 つの batch（全部入るか、全部入らないか）で、
 * どちらも境目が読んだときのままのときだけ効くので、やり直しても、D1 を共有する Worker が同時に流しても、2 度は足さない。
 * 進めた後の境目を返す（進める所が無ければ null）
 */
export async function keepCostTotals(env: { DB: D1Database }, now: number): Promise<number | null> {
  const mark = await env.DB.prepare("SELECT until FROM otel_totals_until").first<{
    until: number;
  }>();
  if (mark === null) throw new Error("otel_totals_until に行がありません");
  const { until } = mark;
  const from = until > 0 ? until : await oldestReceivedAt(env.DB);
  const next = nextTotalsUntil(until, from, now);
  if (next === null) return null;
  await env.DB.batch([
    env.DB.prepare(ADD_DAY).bind(until, next),
    env.DB.prepare("UPDATE otel_totals_until SET until = ?2 WHERE until = ?1").bind(until, next),
  ]);
  return next;
}

/** 初めの 1 回だけ、記録の無い日を飛ばすために読む（表を全部読む） */
async function oldestReceivedAt(db: D1Database): Promise<number | null> {
  const row = await db
    .prepare("SELECT MIN(received_at) AS at FROM otel_events")
    .first<{ at: number | null }>();
  return row?.at ?? null;
}
