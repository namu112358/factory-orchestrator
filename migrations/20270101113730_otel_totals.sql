-- 30 日たった利用記録（otel_events）の合計を残し、費用のビューを、合計と残った記録を合わせて読む形にする（Issue #2366）。
-- 列の意味・境目・消す仕事が守ることは docs/design/records.md の「利用記録の合計」。
-- 配る順: 先にこのマイグレーションを当て、その後で Worker を配る。当てただけでは合計は空で、集計の答えは変わらない。
DROP VIEW session_pull_costs;
DROP VIEW session_requests;
DROP VIEW run_costs;

CREATE TABLE otel_totals (
  received_day INTEGER NOT NULL,     -- 受けた日（UTC の 0 時）
  day INTEGER NOT NULL,              -- 記録の日（UTC の 0 時）
  repository TEXT NOT NULL,          -- 記録のリポジトリ
  session_id TEXT,
  ccr_session_id TEXT,
  issue INTEGER,
  run INTEGER,
  name TEXT NOT NULL,
  model TEXT,
  agent_id TEXT,
  agent_name TEXT,
  of_subagent INTEGER NOT NULL,      -- 属性に agent_id があった（値を残していない古い記録も 1）
  work_at INTEGER,                   -- ここから 4 つは、合計に入れたときの session_request_links の割り当て
  pull_repository TEXT,
  pr INTEGER,
  basis TEXT,                        -- NULL は、人と進めたセッションの API の呼び出しでない行
  events INTEGER NOT NULL,
  failures INTEGER NOT NULL,         -- 失敗した道具の数
  recorded_tools INTEGER NOT NULL,   -- local_activities に結べた道具の数
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_creation_tokens INTEGER,
  cost_usd REAL,                     -- 丸めない。値が 1 つも無ければ NULL（トークンも同じ）
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL
);

CREATE INDEX otel_totals_session ON otel_totals (session_id);

-- 境目。received_at がこれより前の記録は otel_totals から、以後は otel_events から読む（D1 全体で 1 行）
CREATE TABLE otel_totals_until (
  only_row INTEGER NOT NULL UNIQUE CHECK (only_row = 1),
  until INTEGER NOT NULL
);
INSERT INTO otel_totals_until (only_row, until) VALUES (1, 0);

-- 費用と件数を、合計と残った記録を合わせて読む。残った記録は 1 件 1 行（events は 1）
CREATE VIEW otel_costs AS
SELECT
  repository, session_id, ccr_session_id, issue, run, name, model,
  json_extract(attributes, '$.agent_id') AS agent_id,
  json_extract(attributes, '$."agent.name"') AS agent_name,
  INSTR(attribute_keys, '"agent_id"') > 0 AS of_subagent,
  json_extract(attributes, '$.tool_use_id') AS tool_use_id,
  1 AS events,
  COALESCE(name = 'claude_code.tool_result' AND success = 0, 0) AS failures,
  0 AS recorded_tools,
  input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd,
  at AS first_at,
  at AS last_at
FROM otel_events
WHERE received_at >= COALESCE((SELECT until FROM otel_totals_until), 0)
UNION ALL
SELECT
  repository, session_id, ccr_session_id, issue, run, name, model, agent_id, agent_name, of_subagent,
  NULL AS tool_use_id,
  events, failures, recorded_tools,
  input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd, first_at, last_at
FROM otel_totals;

-- 1 行 = otel_events に残っている、人と進めるセッションの API の呼び出し 1 回。0075 の session_requests に id と received_at を足したもので、
-- 決め方は変えていない（work_at・pr・basis の意味は 0075 のコメント）。合計に入れた行も、消すまでは出る
CREATE VIEW session_request_links AS
WITH
-- 取れなかった起動（claimed = 0）も自動の回なので、/claim を呼んだセッションはすべて除く
routine AS (SELECT DISTINCT session_id FROM routine_claims WHERE session_id IS NOT NULL),
asked AS (
  SELECT e.*,
    COALESCE(
      (SELECT MAX(w.at) FROM session_works AS w WHERE w.session_id = e.session_id AND w.at <= e.at),
      (SELECT MIN(w.at) FROM session_works AS w WHERE w.session_id = e.session_id)
    ) AS work_at
  FROM otel_events AS e
  WHERE e.name = 'claude_code.api_request'
    AND e.session_id IS NOT NULL
    AND e.session_id NOT IN (SELECT session_id FROM routine)
),
bounded AS (
  SELECT a.*,
    -- はじめの作業は、伝える前から始まっている
    CASE WHEN EXISTS (
      SELECT 1 FROM session_works AS w WHERE w.session_id = a.session_id AND w.at < a.work_at
    ) THEN a.work_at ELSE 0 END AS since,
    COALESCE(
      (SELECT MIN(w.at) FROM session_works AS w WHERE w.session_id = a.session_id AND w.at > a.work_at),
      9e15
    ) AS until
  FROM asked AS a
),
linked AS (
  SELECT b.*,
    COALESCE(
      (SELECT p.rowid FROM session_pulls AS p
       WHERE p.session_id = b.session_id AND p.at >= b.at AND p.at < b.until ORDER BY p.at LIMIT 1),
      (SELECT p.rowid FROM session_pulls AS p
       WHERE p.session_id = b.session_id AND p.at < b.at AND p.at >= b.since ORDER BY p.at DESC LIMIT 1),
      (SELECT p.rowid FROM session_pulls AS p
       WHERE p.session_id = b.session_id AND p.at >= b.at ORDER BY p.at LIMIT 1)
    ) AS pull
  FROM bounded AS b
)
SELECT
  l.id,
  l.received_at,
  CASE WHEN w.pr IS NULL THEN COALESCE(p.repository, w.repository, l.repository) ELSE w.repository END
    AS repository,
  l.session_id,
  l.at,
  l.work_at,
  COALESCE(w.pr, p.pr) AS pr,
  CASE
    WHEN w.pr IS NOT NULL THEN 'named'
    WHEN p.pr IS NULL THEN 'unlinked'
    WHEN l.work_at IS NULL THEN 'time-only'
    -- 作業の終わり以後の PR を選ぶのは、linked の最後の候補だけ
    WHEN p.at >= l.until THEN 'later-work'
    ELSE 'same-work'
  END AS basis,
  l.cost_usd,
  l.input_tokens,
  l.output_tokens,
  l.cache_read_tokens,
  l.cache_creation_tokens
FROM linked AS l
LEFT JOIN session_works AS w ON w.session_id = l.session_id AND w.at = l.work_at
LEFT JOIN session_pulls AS p ON p.rowid = l.pull;

-- 費用の集計が読む、合計と残った記録を合わせた割り当て。合計の行は id が NULL で、requests はまとめた数、at・last_at は最初と最後の時刻
CREATE VIEW session_requests AS
SELECT
  id, 1 AS requests, repository, session_id, at, at AS last_at, work_at, pr, basis,
  cost_usd, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens
FROM session_request_links
WHERE received_at >= COALESCE((SELECT until FROM otel_totals_until), 0)
UNION ALL
SELECT
  NULL, events, pull_repository, session_id, first_at, last_at, work_at, pr, basis,
  cost_usd, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens
FROM otel_totals
WHERE basis IS NOT NULL
  AND session_id NOT IN (SELECT session_id FROM routine_claims WHERE session_id IS NOT NULL);

-- 列の意味は 0075 と同じ
CREATE VIEW session_pull_costs AS
-- MATERIALIZED が無いと、basis を読む列ごとに割り当ての副問い合わせが流れ直し、読む行が倍になる
WITH r AS MATERIALIZED (SELECT * FROM session_requests)
SELECT
  r.repository,
  r.pr,
  (SELECT MAX(p.title) FROM session_pulls AS p WHERE p.repository = r.repository AND p.pr = r.pr) AS title,
  COUNT(DISTINCT r.session_id) AS sessions,
  SUM(r.requests) AS requests,
  ROUND(SUM(r.cost_usd), 6) AS cost_usd,
  CASE WHEN r.pr IS NOT NULL AND SUM(r.cost_usd) IS NOT NULL
    THEN ROUND(SUM(CASE WHEN r.basis = 'named' THEN r.cost_usd ELSE 0 END), 6) END AS named_usd,
  CASE WHEN r.pr IS NOT NULL AND SUM(r.cost_usd) IS NOT NULL
    THEN ROUND(SUM(CASE WHEN r.basis = 'same-work' THEN r.cost_usd ELSE 0 END), 6) END AS same_work_usd,
  CASE WHEN r.pr IS NOT NULL AND SUM(r.cost_usd) IS NOT NULL
    THEN ROUND(SUM(CASE WHEN r.basis = 'later-work' THEN r.cost_usd ELSE 0 END), 6) END AS later_work_usd,
  CASE WHEN r.pr IS NOT NULL AND SUM(r.cost_usd) IS NOT NULL
    THEN ROUND(SUM(CASE WHEN r.basis = 'time-only' THEN r.cost_usd ELSE 0 END), 6) END AS time_only_usd,
  SUM(r.input_tokens) AS input_tokens,
  SUM(r.output_tokens) AS output_tokens,
  SUM(r.cache_read_tokens) AS cache_read_tokens,
  SUM(r.cache_creation_tokens) AS cache_creation_tokens,
  MIN(r.at) AS first_at,
  MAX(r.last_at) AS last_at
FROM r
GROUP BY r.repository, r.pr;

-- 列の意味は docs/design/records.md の「回とセッション」
CREATE VIEW run_costs AS
WITH run_sessions AS (
  SELECT repository, issue, run, session_id FROM sessions WHERE issue IS NOT NULL AND run IS NOT NULL
  UNION
  SELECT c.repository, c.issue, c.run, c.session_id
  FROM routine_claims AS c
  JOIN sessions AS s ON s.session_id = c.session_id
  WHERE c.claimed = 1 AND (s.issue IS NULL OR s.run IS NULL)
),
usage AS (
  SELECT
    rs.repository,
    rs.issue,
    rs.run,
    COUNT(DISTINCT rs.session_id) AS sessions,
    SUM(CASE WHEN e.name = 'claude_code.tool_result' THEN e.events ELSE 0 END) AS tool_calls,
    SUM(e.failures) AS tool_failures,
    SUM(CASE WHEN e.name = 'claude_code.api_request' THEN e.events ELSE 0 END) AS api_requests,
    SUM(COALESCE(e.input_tokens, 0)) AS input_tokens,
    SUM(COALESCE(e.output_tokens, 0)) AS output_tokens,
    SUM(COALESCE(e.cache_read_tokens, 0)) AS cache_read_tokens,
    SUM(COALESCE(e.cache_creation_tokens, 0)) AS cache_creation_tokens,
    SUM(COALESCE(e.cost_usd, 0)) AS cost_usd
  FROM run_sessions AS rs
  JOIN otel_costs AS e ON e.session_id = rs.session_id
  GROUP BY rs.repository, rs.issue, rs.run
),
models AS (
  SELECT
    rs.repository,
    rs.issue,
    rs.run,
    e.model,
    ROW_NUMBER() OVER (PARTITION BY rs.repository, rs.issue, rs.run ORDER BY SUM(e.events) DESC, e.model) AS n
  FROM run_sessions AS rs
  JOIN otel_costs AS e ON e.session_id = rs.session_id
  WHERE e.name = 'claude_code.api_request' AND e.model IS NOT NULL
  GROUP BY rs.repository, rs.issue, rs.run, e.model
)
SELECT
  r.repository,
  r.issue,
  r.run,
  r.job,
  r.requested_at,
  r.fired_at,
  r.claimed_at,
  r.ended_at,
  r.end_kind,
  r.outcome,
  r.fire_failures,
  COALESCE(u.sessions, 0) AS sessions,
  COALESCE(u.tool_calls, 0) AS tool_calls,
  COALESCE(u.tool_failures, 0) AS tool_failures,
  COALESCE(u.api_requests, 0) AS api_requests,
  COALESCE(u.input_tokens, 0) AS input_tokens,
  COALESCE(u.output_tokens, 0) AS output_tokens,
  COALESCE(u.cache_read_tokens, 0) AS cache_read_tokens,
  COALESCE(u.cache_creation_tokens, 0) AS cache_creation_tokens,
  ROUND(COALESCE(u.cost_usd, 0), 6) AS cost_usd,
  m.model
FROM runs AS r
LEFT JOIN usage AS u ON u.repository = r.repository AND u.issue = r.issue AND u.run = r.run
LEFT JOIN models AS m ON m.repository = r.repository AND m.issue = r.issue AND m.run = r.run AND m.n = 1;
