-- 人と進めるセッションが POST /pull で作った PR。OTel の記録（otel_events.session_id）の費用を PR に結ぶ
-- （queries/session-costs.sql）。1 つのセッションが PR をいくつも作ることも、1 つの PR をいくつものセッションが続けることもある。
-- 配る順: 先にこのマイグレーションを当て、その後で Worker を配る（逆でも PR は作れるが、当てるまでの結びが残らない）。
CREATE TABLE session_pulls (
  repository TEXT NOT NULL,
  session_id TEXT NOT NULL,
  pr INTEGER NOT NULL,
  title TEXT NOT NULL,               -- 作ったときの題
  at INTEGER NOT NULL,
  PRIMARY KEY (repository, session_id, pr)
);

-- 1 行 = 人と進めるセッションの PR（pr が NULL の行は、PR に結べなかったセッションの合計）。読み方と前提は queries/session-costs.sql
CREATE VIEW session_pull_costs AS
WITH
-- 取れなかった起動（claimed = 0）も自動の回なので、/claim を呼んだセッションはすべて除く
routine AS (SELECT DISTINCT session_id FROM routine_claims WHERE session_id IS NOT NULL),
spent AS (
  SELECT
    repository,
    session_id,
    COUNT(*) AS requests,
    SUM(COALESCE(cost_usd, 0)) AS cost_usd,
    SUM(COALESCE(input_tokens, 0)) AS input_tokens,
    SUM(COALESCE(output_tokens, 0)) AS output_tokens,
    MIN(at) AS first_at,
    MAX(at) AS last_at
  FROM otel_events
  WHERE name = 'claude_code.api_request'
    AND session_id IS NOT NULL
    AND session_id NOT IN (SELECT session_id FROM routine)
  GROUP BY repository, session_id
),
linked AS (
  SELECT
    COALESCE(p.repository, s.repository) AS repository,
    p.pr,
    p.title,
    s.session_id,
    s.requests,
    s.first_at,
    s.last_at,
    1.0 / COUNT(*) OVER (PARTITION BY s.repository, s.session_id) AS share,
    s.cost_usd,
    s.input_tokens,
    s.output_tokens
  FROM spent AS s
  LEFT JOIN session_pulls AS p ON p.session_id = s.session_id
)
SELECT
  repository,
  pr,
  MAX(title) AS title,
  COUNT(DISTINCT session_id) AS sessions,
  SUM(requests) AS requests,
  ROUND(SUM(cost_usd * share), 6) AS cost_usd,
  CAST(ROUND(SUM(input_tokens * share)) AS INTEGER) AS input_tokens,
  CAST(ROUND(SUM(output_tokens * share)) AS INTEGER) AS output_tokens,
  MIN(first_at) AS first_at,
  MAX(last_at) AS last_at
FROM linked
GROUP BY repository, pr;
