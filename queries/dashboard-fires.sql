-- 監視のダッシュボードの材料（Issue #198。docs/runbooks/dashboard.md）。scripts/collect-dashboard.ts が流す。
-- __REPOSITORY__（owner/name）と __SINCE__（期間の始まり。UNIX 時刻のミリ秒）は仮の文字のまま置き、道具が置き換える。
-- 人に結びつく列（session_id・ccr_session_id・owner・attributes など）は選ばない。
-- 起動: /fire を呼んだ記録（hourly・summary の材料）
SELECT issue, job, result, http_status, called_at FROM routine_fire_attempts WHERE repository='__REPOSITORY__' AND called_at>=__SINCE__;
