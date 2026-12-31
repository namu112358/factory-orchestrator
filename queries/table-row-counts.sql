-- マイグレーションを当てる前に、見積もりに要る表の行数を取る見本（Issue #299。scripts/estimate-d1-writes.ts）。
-- 見積もるファイルが作り直す・索引を作る・UPDATE・DELETE する表を並べる（道具が「行数が渡されていない表」を出したら足す）。
--
--   npx wrangler d1 execute routines-metrics --remote --json --command="$(cat queries/table-row-counts.sql)" > counts.json
--   node --experimental-strip-types scripts/estimate-d1-writes.ts migrations/00NN_xxx.sql --rows-file counts.json --remaining <1 日の残り>
--
-- 中身が「--」で始まるので、--command="..." の形で渡す（--command "..." だと wrangler が引数と読み違える）。
-- 表ごとに 1 文にする（UNION ALL でつなぐと、D1 は compound SELECT を 5 つまでしか受けず、6 つめで落ちる）。
-- wrangler は文ごとの結果を並べて返し、道具はそれをつないで読む。配りのワークフロー（docs/runbooks/deploy.md）も、このファイルを流す。
--
-- はじめの 6 つは 0025_repository.sql で作り直した表、session_pulls は 0050_session_works.sql で索引を足す表、
-- claude_api_keys は 0058_claude_keys.sql が行を写す元の表、review_thread_targets は 0072_review_thread_judgments.sql で索引を足す表、
-- routine_dones は 0082_researched_outcome.sql で作り直す表。
SELECT 'director_inbox' AS name, COUNT(*) AS n FROM director_inbox;
SELECT 'runs' AS name, COUNT(*) AS n FROM runs;
SELECT 'pull_requests' AS name, COUNT(*) AS n FROM pull_requests;
SELECT 'pr_revisions' AS name, COUNT(*) AS n FROM pr_revisions;
SELECT 'slack_notices' AS name, COUNT(*) AS n FROM slack_notices;
SELECT 'rejected_requests' AS name, COUNT(*) AS n FROM rejected_requests;
SELECT 'session_pulls' AS name, COUNT(*) AS n FROM session_pulls;
SELECT 'claude_api_keys' AS name, COUNT(*) AS n FROM claude_api_keys;
SELECT 'review_thread_targets' AS name, COUNT(*) AS n FROM review_thread_targets;
SELECT 'routine_dones' AS name, COUNT(*) AS n FROM routine_dones;
