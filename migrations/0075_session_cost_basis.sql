-- 人と進めた PR の費用に、どの根拠でその PR に結んだか（basis）を付ける（Issue #1740）。
-- 0050 のビューを作り直すだけで、表のデータ・費用の額・どの PR に割り当てるかは変えない。
-- 配る順: どちらが先でもよい（Worker はこのビューを読まない）。
DROP VIEW session_pull_costs;
DROP VIEW session_requests;

-- 1 行 = 人と進めるセッションの API の呼び出し 1 回。どの作業の・どの PR のためのものかを、時刻で決める。
--   work_at: そのとき伝えてあった作業。はじめに伝える前の分は、はじめの作業に入れる。1 度も伝えていなければ NULL
--   pr: 上から順に、作業を伝えたときに名指しした PR → 同じ作業の中で次に作った PR → 同じ作業の中で前に作った PR
--       → 後の作業で次に作った PR（調査の後に実装して PR を出したときの、調査の分）→ NULL
--   basis: その pr を選んだ根拠（区分の意味は docs/design/worker.md の「POST /work」）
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

-- 1 行 = 人と進めるセッションの PR（pr が NULL の行は、PR に結べなかった分の合計）。読み方は queries/session-costs.sql
--   *_usd（cost_usd のほか）: cost_usd の、根拠ごとの内訳。pr が NULL の行は、全部が unlinked なので NULL にする
CREATE VIEW session_pull_costs AS
-- MATERIALIZED が無いと、basis を読む列ごとに割り当ての副問い合わせが流れ直し、読む行が倍になる
WITH r AS MATERIALIZED (SELECT * FROM session_requests)
SELECT
  r.repository,
  r.pr,
  (SELECT MAX(p.title) FROM session_pulls AS p WHERE p.repository = r.repository AND p.pr = r.pr) AS title,
  COUNT(DISTINCT r.session_id) AS sessions,
  COUNT(*) AS requests,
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
  MAX(r.at) AS last_at
FROM r
GROUP BY r.repository, r.pr;
