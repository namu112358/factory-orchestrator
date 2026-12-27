-- 今ある行のリポジトリの列を、今の GITHUB_REPOSITORY の値で埋める（Issue #135。docs/design/repositories.md）
--
-- 使い方:
--   migrations/0025_repository.sql を当てた直後と、新しい Worker を配った直後の 2 度流す（2 度めは、その間に前の Worker が書いた
--   '' の行を埋める）。__REPOSITORY__ を、配る Worker の設定 GITHUB_REPOSITORY の値（owner/name）に置き換えてから流す
--   （実物の名前をリポジトリに書かないため、ここは仮の文字のまま）。値は、配る設定のファイルから写し、手で打たない
--   （1 字でも違うと、新しい Worker の行と別のリポジトリになる）。
--     grep '"GITHUB_REPOSITORY"' wrangler.jsonc
--     sed 's#__REPOSITORY__#owner/name#g' queries/backfill-repository.sql > /tmp/backfill.sql
--     grep -c "__REPOSITORY__" /tmp/backfill.sql   # 0 であること
--     npx wrangler d1 execute routines-metrics --remote --file /tmp/backfill.sql
--   流した後に queries/repository-values.sql で、どの表も値が 1 つだけ（'' が無く、新しい Worker の行と同じ値）なのを確かめる
--   （前提 4 の後は、otel_events と sessions の '' は残っていてよい）。
--   2 つめのリポジトリの Worker を配る前に済ませる（それより後だと、2 つめのリポジトリの行と見分けられない）。
--
-- 前提:
--   1. 埋めるのは、リポジトリの列が既定の値（''）の行だけ。もう埋まった行には触らない（2 度流しても同じ）。
--   2. 0025 の前の行は、どれも 1 つめのリポジトリの行（D1 を共有する前なので）。
--   3. 主キーにリポジトリを含む表（runs・pull_requests・pr_revisions・director_inbox・slack_notices・rejected_requests）も、
--      ぶつからない。0031 を当てるまでは、前の鍵の一意の索引（*_single）があるので、同じ前の鍵の '' の行と埋まった行は並ばない。
--   4. OTel の記録を vcs.* でリポジトリに分ける Worker（Issue #1155）が動き始めた後は、otel_events・otel_metrics・otel_spans・
--      sessions の 4 行を外して流す。その '' は台帳に無いリポジトリの記録で、埋めると、その費用がこのリポジトリに混ざる。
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
