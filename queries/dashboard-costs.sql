-- 監視のダッシュボードの材料（Issue #198。docs/runbooks/dashboard.md）。scripts/collect-dashboard.ts が流す。
-- __REPOSITORY__（owner/name）と __SINCE__（期間の始まり。UNIX 時刻のミリ秒）は仮の文字のまま置き、道具が置き換える。
-- 人に結びつく列（session_id・ccr_session_id・owner・attributes など）は選ばない。
-- 費用: api_request の費用（米ドル。summary の材料）
SELECT issue, at, cost_usd FROM otel_events WHERE repository='__REPOSITORY__' AND cost_usd IS NOT NULL AND at>=__SINCE__;
