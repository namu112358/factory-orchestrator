-- 今ある行のリポジトリの列を、今の GITHUB_REPOSITORY の値で埋める（Issue #135。docs/repositories.md）
--
-- 使い方:
--   migrations/0025_repository.sql を当てた直後に、1 度だけ流す。__REPOSITORY__ を、今の Worker の設定 GITHUB_REPOSITORY の値
--   （owner/name）に置き換えてから流す（実物の名前をリポジトリに書かないため、ここは仮の文字のまま）。
--     sed 's#__REPOSITORY__#owner/name#g' queries/backfill-repository.sql > /tmp/backfill.sql
--     npx wrangler d1 execute routines-metrics --remote --file /tmp/backfill.sql
--   2 つめのリポジトリの Worker を配る前に流す（それより後だと、2 つめのリポジトリの行と見分けられない）。
--
-- 前提:
--   1. 埋めるのは、リポジトリの列が既定の値（''）の行だけ。もう埋まった行には触らない（2 度流しても同じ）。
--   2. 0025 の前の行は、どれも 1 つめのリポジトリの行（D1 を共有する前なので）。
--   3. 主キーにリポジトリを含む表（runs・pull_requests・pr_revisions・director_inbox・slack_notices・rejected_requests）も、
--      '' の行を書き換えるだけなので、ぶつからない（同じ鍵の行が、もう埋まった値で無い限り。0025 の直後なら無い）。
UPDATE github_events SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE session_signals SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE tasks SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE director_inbox SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE turn_transitions SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE director_actions SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE director_stale_events SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE reconcile_runs SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE reconcile_fixes SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE routine_fires SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE routine_fire_attempts SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE routine_claims SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE routine_dones SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE otel_events SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE otel_metrics SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE otel_spans SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE github_writes SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE pull_requests SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE pr_revisions SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE check_results SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE reviews SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE runs SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE sessions SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE slack_notices SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE rejected_requests SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE approval_waits SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE plan_shadow SET repository = '__REPOSITORY__' WHERE repository = '';
UPDATE status_writes SET repository = '__REPOSITORY__' WHERE repository = '';
