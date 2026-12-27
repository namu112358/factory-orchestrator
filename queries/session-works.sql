-- 人と進めるセッションの、作業ごと・日ごと（日本時間）の費用。管理画面（src/console/works.ts）が ?4 に始まりの時刻を渡して使う
--
-- 読み方:
--   kind  セッションが伝えた種類（session_works）。NULL は、伝えずに PR を作ったセッション（種類は題から読む）
--   cost  Claude Code が見積もった費用（米ドル）。請求の額ではない。NULL は記録なし
--
-- 前提:
--   1. 作業を伝えたセッションは、次に伝えた時刻までの費用をその作業に入れる。はじめに伝える前の分は、はじめの作業に入れる。
--   2. 伝えずに PR を n 個作ったセッションは、n 等分する（queries/session-costs.sql と同じ）。
--   3. 伝えず、PR も作らなかったセッションは、どのリポジトリのものか分からないので入らない（session-costs.sql の pr が NULL の行）。
--   4. /claim を呼んだセッション（自動の回）は除く。
WITH works AS (
  SELECT repository, session_id, at, kind, title, NULL AS pr, 1.0 AS share,
    CASE WHEN LAG(at) OVER told IS NULL THEN 0 ELSE at END AS since,
    LEAD(at) OVER told AS until
  FROM session_works
  WINDOW told AS (PARTITION BY session_id ORDER BY at)
  UNION ALL
  SELECT repository, session_id, at, NULL, title, pr,
    1.0 / COUNT(*) OVER (PARTITION BY session_id), 0, NULL
  FROM session_pulls
  WHERE session_id NOT IN (SELECT session_id FROM session_works)
)
SELECT w.repository, w.kind, w.title, w.pr,
  (COALESCE(e.at, w.at) + 32400000) / 86400000 * 86400000 - 32400000 AS at,
  SUM(e.cost_usd * w.share) AS cost
FROM works AS w
LEFT JOIN otel_events AS e
  ON e.session_id = w.session_id AND e.name = 'claude_code.api_request'
  AND e.at >= w.since AND (w.until IS NULL OR e.at < w.until)
WHERE COALESCE(e.at, w.at) >= ?4
  -- 終わったセッションの記録を、開くたびに全部は読まない
  AND (w.at >= ?4 OR EXISTS (
    SELECT 1 FROM otel_events AS x WHERE x.session_id = w.session_id AND x.at >= ?4))
  AND w.session_id NOT IN (SELECT session_id FROM routine_claims WHERE session_id IS NOT NULL)
GROUP BY w.repository, w.session_id, w.at, w.kind, w.title, w.pr, 5
