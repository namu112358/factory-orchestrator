-- 記録の表のリポジトリの列に入っている値と行の数（Issue #135。docs/design/repositories.md）
--
-- 何が分かるか:
--   queries/backfill-repository.sql で埋めた値が、Worker の設定 GITHUB_REPOSITORY と 1 字も違わないかを確かめる。
--   新しい Worker が書いた行は、GITHUB_REPOSITORY の値をそのまま持つ。埋めた値と違えば、同じ表に 2 つの値が並ぶ。
--
-- 読み方:
--   1 つのリポジトリの間は、どの表も repository が 1 つの値だけ（'' は無い）なら正しい。ただし otel_events と sessions の
--   '' は、台帳に無いリポジトリの記録でもある（Issue #1155）。名前を残さないための行なので、'' のままが正しい。埋めない。
--   ほかの表に '' が残っていれば、backfill-repository.sql をもう 1 度流す。値が 2 つ並んでいれば、埋めた値が違っていたので、
--   `UPDATE <表> SET repository = '<正しい値>' WHERE repository = '<違う値>'` で直す（主キーにリポジトリを含む表も、
--   正しい値の同じ鍵の行が無ければ通る。あれば、その行をどちらに寄せるかを決めてから直す）。
--   2 つめのリポジトリを配った後は、値が 2 つになるのが正しい。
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
