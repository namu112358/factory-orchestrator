-- D1 に書く行を減らす（Issue #271。docs/d1-writes.md）。D1 は索引に書いた行も「書いた行」と数えるので、Worker と Cron が
-- 流す問い合わせが使わない索引を消す。あわせて、1 日の書き込みを見積もる目印（表ごとの rowid の最大）を毎時の突き合わせの
-- 記録に足す。
--
-- 当てるときに書く行の見積もり: 数十行まで。
--   - DROP INDEX は、索引の行を 1 つずつ書き換えない（sqlite_master の行を消し、索引のページを空きにする）。
--     もし D1 が消した索引の行まで数えても、上限は消す索引の行の数（= その表の行の数）の合計で、当てる前に
--     scripts/estimate-d1-writes.ts と queries/table-row-counts.sql（README の「D1 の表を作る」）で確かめられる。
--   - ALTER TABLE ... ADD COLUMN は、今ある行を書き直さない（sqlite_master の 1 行を書き換える。足した列は NULL）。
--   - 表の作り直し・行の埋め直しはしない。
--
-- 消す索引の確かめ: 全部のマイグレーション（0029 の前まで）を当てた SQLite で、queries/ の全部の問い合わせと、Worker が流す
-- 問い合わせ（src/ の SQL）を EXPLAIN QUERY PLAN にかけた。
--   Worker が毎時・出来事ごとに流す問い合わせのうち、消す索引を使うのは、セッションの行の書き直し（src/otlp.ts の
--   sessionStatement。記録を受けるたび）の、モデルを決める副問い合わせだけ。otel_events_name（name = 'claude_code.api_request'）
--   で全部のセッションの api_request を読んでいた。消すと otel_events_session（session_id = ?）で引くので、読む行は減る。
--   手で流す問い合わせは、次のものが消す索引を使っていて、消した後は表を全部読む形になる（読む行が増えるだけで、答えは同じ）:
--     otel_events_name:  otel-cost-by-issue.sql・otel-stop-reasons.sql・cost-by-job.sql・rebuild-sessions.sql
--     otel_events_issue: dashboard-costs.sql（scripts/collect-dashboard.ts）・cost-by-job.sql・backfill-repository.sql・
--                        repository-values.sql
--     otel_metrics_issue・otel_spans_issue: backfill-repository.sql
--     github_events_pr:  rebuild-pull-requests.sql・rebuild-pr-revisions.sql・ignored-events.sql・d1-writes-by-day.sql・
--                        backfill-repository.sql・repository-values.sql
--     plan_shadow_at:    shadow-writes.sql・d1-writes-by-day.sql
--   otel_metrics_name・otel_spans_trace・otel_spans_name・github_events_sha は、どの問い合わせも使っていない。
--
-- 残す索引: github_events_issue（毎時の突き合わせの網。src/reconcile.ts の readNetIssues が repository・issue で引く。消すと毎時
--   github_events を全部読む）・otel_events_session・otel_spans_session（セッションで引く）・plan_shadow_issue_at（網と plan の
--   見直しの記録を Issue で引く）。
--
-- 番号: 0026 は migrations-next/0026_repository_split.sql に取ってあるので、今ある最新（0028）の次の 0029 にする。
--
-- 配る順: 先に当て、その後で Worker を配る。逆にしても落ちない: 配った Worker は、reconcile_runs に d1_rowids の列が無ければ
--   その列を除いて毎時の記録を書く（目印だけが無い。GET /state の d1Writes は since・ratio が null）。前の版の Worker は新しい
--   列に触らず、消した索引に頼らないので、当てた後も書ける。何度流しても同じにはならない（ADD COLUMN は 2 回めで落ちる）ので、
--   1 度だけ当てる。
DROP INDEX IF EXISTS otel_events_name;
DROP INDEX IF EXISTS otel_events_issue;
DROP INDEX IF EXISTS otel_metrics_name;
DROP INDEX IF EXISTS otel_metrics_issue;
DROP INDEX IF EXISTS otel_spans_issue;
DROP INDEX IF EXISTS otel_spans_trace;
DROP INDEX IF EXISTS otel_spans_name;
DROP INDEX IF EXISTS github_events_pr;
DROP INDEX IF EXISTS github_events_sha;
DROP INDEX IF EXISTS plan_shadow_at;

-- 表ごとの rowid の最大の JSON（表の名前 → 数。毎時の突き合わせが書く。1 日の書き込みの見積もりの目印。src/d1-usage.ts）
ALTER TABLE reconcile_runs ADD COLUMN d1_rowids TEXT;
