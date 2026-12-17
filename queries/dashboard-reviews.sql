-- 監視のダッシュボードの材料（Issue #198。docs/runbooks/dashboard.md）。scripts/collect-dashboard.ts が流す。
-- __REPOSITORY__（owner/name）と __SINCE__（期間の始まり。UNIX 時刻のミリ秒）は仮の文字のまま置き、道具が置き換える。
-- 人に結びつく列（session_id・ccr_session_id・owner・attributes など）は選ばない。
-- 見直し: 読めた見直しの状態（board・lead・waits の材料）
SELECT issue, at, cause, phase, wait, api_calls FROM plan_shadow WHERE repository='__REPOSITORY__' AND engine='plan' AND outcome='ok' AND at>=__SINCE__ ORDER BY issue, at;
