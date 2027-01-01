-- 人と進めるセッションの、作業ごと・日ごと（日本時間）の費用（この 30 日。日の新しい順）
--
-- 読み方:
--   kind  セッションが伝えた種類（session_works）。NULL は、伝えずに PR を作ったセッション（種類は題から見当を付ける）
--   cost  Claude Code が見積もった費用（米ドル）。請求の額ではない。NULL は記録なし
--
-- 前提:
--   1. 費用をどの作業・PR に入れるかは、ビュー session_requests（migrations/20270101113730_otel_totals.sql）が時刻で決める。
--   2. 伝えず、PR も作らなかったセッションは、どのリポジトリのものか分からないので入らない（session-costs.sql の pr が NULL の行）。
WITH since(t) AS (SELECT (unixepoch() - 30 * 86400) * 1000),
works AS (
  SELECT repository, session_id, at, kind, title, NULL AS pr FROM session_works
  UNION ALL
  SELECT repository, session_id, at, NULL, title, pr FROM session_pulls
  WHERE session_id NOT IN (SELECT session_id FROM session_works)
),
-- 期間の中に動いたセッション。ビューの session_id をこれで絞ると、終わったセッションの記録を、開くたびに全部は読まない
active AS MATERIALIZED (
  SELECT DISTINCT w.session_id FROM works AS w
  WHERE (w.at >= (SELECT t FROM since) OR EXISTS (
      SELECT 1 FROM otel_events AS x WHERE x.session_id = w.session_id AND x.at >= (SELECT t FROM since)))
    AND w.session_id NOT IN (SELECT session_id FROM routine_claims WHERE session_id IS NOT NULL)
)
SELECT w.repository, w.kind, w.title, w.pr,
  date(COALESCE(r.at, w.at) / 1000, 'unixepoch', '+9 hours') AS day,
  SUM(r.cost_usd) AS cost
FROM works AS w
LEFT JOIN session_requests AS r
  ON r.session_id = w.session_id
  AND r.session_id IN (SELECT session_id FROM active)
  AND CASE WHEN w.kind IS NULL THEN r.pr = w.pr AND r.repository = w.repository ELSE r.work_at = w.at END
WHERE COALESCE(r.at, w.at) >= (SELECT t FROM since)
  AND w.session_id IN (SELECT session_id FROM active)
GROUP BY w.repository, w.session_id, w.at, w.kind, w.title, w.pr, 5
ORDER BY day DESC, w.repository, cost DESC
