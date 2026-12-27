-- 記録の表のリポジトリの列に入っている値と行の数（Issue #135。docs/design/repositories.md）
--
-- 何が分かるか:
--   どのリポジトリの記録が、どの表に何行あるか。新しいリポジトリの記録が入り始めたか・名前の書き違いが無いかを確かめる。
--
-- 読み方:
--   Worker が書いた行は、設定か台帳のリポジトリの名前をそのまま持つ。知らない名前が並んでいれば、設定か台帳の名前が違う。
--   '' は、リポジトリの分からない記録（断ったリクエスト・台帳に無いリポジトリの OpenTelemetry の記録など。Issue #1155）。埋めない。
SELECT 'github_events' AS table_name, repository, COUNT(*) AS rows FROM github_events GROUP BY repository
UNION ALL SELECT 'director_inbox', repository, COUNT(*) FROM director_inbox GROUP BY repository
UNION ALL SELECT 'turn_transitions', repository, COUNT(*) FROM turn_transitions GROUP BY repository
UNION ALL SELECT 'director_actions', repository, COUNT(*) FROM director_actions GROUP BY repository
UNION ALL SELECT 'runs', repository, COUNT(*) FROM runs GROUP BY repository
UNION ALL SELECT 'routine_claims', repository, COUNT(*) FROM routine_claims GROUP BY repository
UNION ALL SELECT 'pull_requests', repository, COUNT(*) FROM pull_requests GROUP BY repository
UNION ALL SELECT 'sessions', repository, COUNT(*) FROM sessions GROUP BY repository
UNION ALL SELECT 'otel_events', repository, COUNT(*) FROM otel_events GROUP BY repository
UNION ALL SELECT 'session_signals', repository, COUNT(*) FROM session_signals GROUP BY repository
UNION ALL SELECT 'slack_notices', repository, COUNT(*) FROM slack_notices GROUP BY repository
UNION ALL SELECT 'rejected_requests', repository, COUNT(*) FROM rejected_requests GROUP BY repository
UNION ALL SELECT 'plan_shadow', repository, COUNT(*) FROM plan_shadow GROUP BY repository
ORDER BY table_name, repository;
