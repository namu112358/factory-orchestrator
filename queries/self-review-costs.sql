-- 自己レビュー 1 回ごとの費用（1 行 = 自己レビュー 1 回。古い順）
--
-- 何が分かるか:
--   最初の 10 回で 1 回が 0.5 ドルを超えるかと、使った費用の合計（上限と残りの出し方は docs/runbooks/self-review-compare.md）。
--
-- 読み方:
--   n             古い順の番号
--   started_at・at  始まりと結果の時刻（UNIX 時刻のミリ秒）
--   sessions      その間に、その clone で道具を動かしたセッションの数。1 でなければ、どのセッションの費用か決められない
--   requests      足した API の呼び出しの数
--   cost_usd      1 回の費用（米ドル。Claude Code の見積もり）。測れなければ、0 ではなく NULL
--   measured・total_usd  その行までの、測れた回数と費用の合計。1 回の平均は total_usd / measured
--
-- 前提:
--   1. local_findings にセッションの列は無いので、local_activities にある tool_use_id で、始まりから結果までの tool_result と結ぶ。
--      フックか OTel の記録が届いていない回は、NULL になる。
--   2. サブエージェントの分は除く。組にならなかった自己レビューも、費用はかかっているので入れる。
--   3. 同じブランチで PR を作り直すと、同じ記録が 2 つの PR に載るので、新しい PR の 1 行にまとめる。
--   4. otel_events を 1 回、全部読む（時刻だけの索引が無い）。何度も流さない。
WITH
self AS MATERIALIZED (
  SELECT MAX(pr) AS pr, rowid AS id, repository, clone, head, verdict, at,
    CAST(ROUND((julianday(
      CASE WHEN output GLOB 'self-review: start=*' THEN substr(output, 20, instr(output || char(10), char(10)) - 20) END
    ) - 2440587.5) * 86400000) AS INTEGER) AS started_at
  FROM local_findings
  WHERE kind = 'review' AND name = 'self-review'
  GROUP BY repository, clone, at
),
command AS MATERIALIZED (
  SELECT id, repository, clone FROM local_activities
  WHERE kind = 'bash' AND clone IN (SELECT clone FROM self)
),
used AS MATERIALIZED (
  SELECT session_id, at, json_extract(attributes, '$.tool_use_id') AS tool_use_id
  FROM otel_events
  WHERE name = 'claude_code.tool_result' AND session_id IS NOT NULL AND at > (SELECT MIN(started_at) FROM self)
),
ran AS MATERIALIZED (
  SELECT c.repository, c.clone, u.session_id, u.at FROM used AS u JOIN command AS c ON c.id = u.tool_use_id
),
linked AS MATERIALIZED (
  SELECT s.*, COUNT(DISTINCT r.session_id) AS sessions, MAX(r.session_id) AS session_id
  FROM self AS s
  LEFT JOIN ran AS r ON r.repository = s.repository AND r.clone = s.clone AND r.at > s.started_at AND r.at <= s.at
  GROUP BY s.id
),
cost AS (
  SELECT l.id, COUNT(*) AS requests, SUM(e.cost_usd) AS cost_usd
  FROM linked AS l
  JOIN otel_events AS e ON e.session_id = l.session_id AND e.at > l.started_at AND e.at <= l.at
  WHERE l.sessions = 1 AND e.name = 'claude_code.api_request' AND INSTR(e.attribute_keys, '"agent_id"') = 0
  GROUP BY l.id
)
SELECT ROW_NUMBER() OVER o AS n, l.repository, l.pr, l.head, l.verdict, l.started_at, l.at, l.sessions,
  c.requests, ROUND(c.cost_usd, 6) AS cost_usd,
  COUNT(c.cost_usd) OVER o AS measured, ROUND(SUM(c.cost_usd) OVER o, 6) AS total_usd
FROM linked AS l LEFT JOIN cost AS c ON c.id = l.id
WINDOW o AS (ORDER BY l.at, l.id)
ORDER BY n
