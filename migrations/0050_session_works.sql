-- 人と進めるセッションが POST /work で伝えた、今の作業の種類と題（docs/design/worker.md の「POST /work」）と、
-- 費用の記録を作業と PR に結ぶビュー。会話の中身は入れない。
-- 配る順: 先にこのマイグレーションを当て、その後で Worker と管理画面を配る（逆にすると、作り直すビューの新しい列が無いので、
--   当てるまで管理画面のダッシュボードが読めない）。前の版の Worker と管理画面は、作り直した後のビューでもそのまま動く。
CREATE TABLE IF NOT EXISTS session_works (
  repository TEXT NOT NULL,
  session_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,                -- src/dispatch/core/work-kinds.ts の WORK_KINDS
  title TEXT NOT NULL,
  pr INTEGER,                        -- 前に作った PR の続きのとき、その番号
  PRIMARY KEY (session_id, at)
);

CREATE INDEX IF NOT EXISTS session_pulls_session ON session_pulls (session_id, at);

-- 1 行 = 人と進めるセッションの API の呼び出し 1 回。どの作業の・どの PR のためのものかを、時刻で決める。
--   work_at: そのとき伝えてあった作業。はじめに伝える前の分は、はじめの作業に入れる。1 度も伝えていなければ NULL
--   pr: 上から順に、作業を伝えたときに名指しした PR → 同じ作業の中で次に作った PR → 同じ作業の中で前に作った PR
--       → 後の作業で次に作った PR（調査の後に実装して PR を出したときの、調査の分）→ NULL
CREATE VIEW session_requests AS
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
  CASE WHEN w.pr IS NULL THEN COALESCE(p.repository, w.repository, l.repository) ELSE w.repository END
    AS repository,
  l.session_id,
  l.at,
  l.work_at,
  COALESCE(w.pr, p.pr) AS pr,
  l.cost_usd,
  l.input_tokens,
  l.output_tokens,
  l.cache_read_tokens,
  l.cache_creation_tokens
FROM linked AS l
LEFT JOIN session_works AS w ON w.session_id = l.session_id AND w.at = l.work_at
LEFT JOIN session_pulls AS p ON p.rowid = l.pull;

-- 1 行 = 人と進めるセッションの PR（pr が NULL の行は、PR に結べなかった分の合計）。読み方は queries/session-costs.sql
DROP VIEW IF EXISTS session_pull_costs;
CREATE VIEW session_pull_costs AS
SELECT
  r.repository,
  r.pr,
  (SELECT MAX(p.title) FROM session_pulls AS p WHERE p.repository = r.repository AND p.pr = r.pr) AS title,
  COUNT(DISTINCT r.session_id) AS sessions,
  COUNT(*) AS requests,
  ROUND(SUM(r.cost_usd), 6) AS cost_usd,
  SUM(COALESCE(r.input_tokens, 0)) AS input_tokens,
  SUM(COALESCE(r.output_tokens, 0)) AS output_tokens,
  SUM(COALESCE(r.cache_read_tokens, 0)) AS cache_read_tokens,
  SUM(COALESCE(r.cache_creation_tokens, 0)) AS cache_creation_tokens,
  MIN(r.at) AS first_at,
  MAX(r.at) AS last_at
FROM session_requests AS r
GROUP BY r.repository, r.pr;
