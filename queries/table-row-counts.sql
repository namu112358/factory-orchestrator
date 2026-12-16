-- マイグレーションを当てる前に、見積もりに要る表の行数を取る見本（Issue #299。scripts/estimate-d1-writes.ts）。
-- 見積もるファイルが作り直す・索引を作る・UPDATE・DELETE する表を並べる（道具が「行数が渡されていない表」を出したら足す）。
--
--   npx wrangler d1 execute routines-metrics --remote --json --command "$(cat queries/table-row-counts.sql)" > counts.json
--   node --experimental-strip-types scripts/estimate-d1-writes.ts migrations/00NN_xxx.sql --rows-file counts.json --remaining <1 日の残り>
--
-- 例は 0025_repository.sql で作り直した表。
SELECT 'director_inbox' AS name, COUNT(*) AS n FROM director_inbox
UNION ALL SELECT 'runs', COUNT(*) FROM runs
UNION ALL SELECT 'pull_requests', COUNT(*) FROM pull_requests
UNION ALL SELECT 'pr_revisions', COUNT(*) FROM pr_revisions
UNION ALL SELECT 'slack_notices', COUNT(*) FROM slack_notices
UNION ALL SELECT 'rejected_requests', COUNT(*) FROM rejected_requests;
