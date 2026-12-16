-- D1 に書く行を減らす（Issue #271。docs/d1-writes.md）。D1 は索引に書いた行も「書いた行」と数えるので、どの問い合わせも
-- 使っていない索引を消す。あわせて、1 日の書き込みを見積もる目印（表ごとの rowid の最大）を毎時の突き合わせの記録に足す。
--
-- 当てるときに書く行の見積もり: 数十行まで。
--   - DROP INDEX は、索引の行を 1 つずつ書き換えない（sqlite_master の行を消し、索引のページを空きにする）。
--     もし D1 が消した索引の行まで数えても、上限は消す索引の行の数（= その表の行の数）の合計で、当てる前に
--     docs/d1-writes.md の「マイグレーションの前に見積もる」の問い合わせで確かめられる。
--   - ALTER TABLE ... ADD COLUMN は、今ある行を書き直さない（sqlite_master の 1 行を書き換える。足した列は NULL）。
--   - 表の作り直し・行の埋め直しはしない。
--
-- 消す索引と、使っていないことの確かめ（queries/ と src/ を読んだ。どれも、その表を索引の列で絞らないか、全部を読む）:
--   otel_events_name（name, at）・otel_events_issue（repository, issue, run, at）:
--     otel-cost-by-issue.sql・otel-stop-reasons.sql・cost-by-job.sql は名前で絞って全部を足し合わせる（索引が無くても読む行は同じ
--     程度）。セッションの行の書き直し（src/otlp.ts）・run_costs・rebuild-sessions.sql は session_id で引く（otel_events_session は残す）。
--   otel_metrics_name・otel_metrics_issue: otel_metrics を読む問い合わせは無い。
--   otel_spans_issue・otel_spans_trace・otel_spans_name: otel-spans-by-issue.sql は session_id で結ぶ（otel_spans_session は残す）。
--   github_events_issue・github_events_pr・github_events_sha: github_events を読むのは queries/rebuild-*.sql と ignored-events.sql
--     だけで、どれも fact・ignored・event で絞って全部を読む（rebuild-pr-revisions.sql の (repository, pr, sha) は fact の JSON から
--     出した値の CTE を引くので、この索引は使わない）。Worker は delivery_id（主キー）で書き換えるだけ。
--   plan_shadow_at（at）: plan_shadow を読む問い合わせは engine で絞るか repository・issue の順に読む（plan_shadow_issue_at は残す）。
--     Worker は読まない。
--
-- 番号: 0026 は migrations-next/0026_repository_split.sql に取ってあるので、今ある最新（0028）の次の 0029 にする。
--
-- 配る順: 先に当て、その後で Worker を配る（逆にすると、配った Worker の reconcile_runs への書き込みが、無い列で落ちる。
--   落ちても突き合わせ（見直しに積む）は済み、記録だけを落とす）。前の版の Worker は新しい列に触らず、消した索引も読まないので、
--   当てた後も書ける。何度流しても同じにはならない（ADD COLUMN は 2 回めで落ちる）ので、1 度だけ当てる。
DROP INDEX IF EXISTS otel_events_name;
DROP INDEX IF EXISTS otel_events_issue;
DROP INDEX IF EXISTS otel_metrics_name;
DROP INDEX IF EXISTS otel_metrics_issue;
DROP INDEX IF EXISTS otel_spans_issue;
DROP INDEX IF EXISTS otel_spans_trace;
DROP INDEX IF EXISTS otel_spans_name;
DROP INDEX IF EXISTS github_events_issue;
DROP INDEX IF EXISTS github_events_pr;
DROP INDEX IF EXISTS github_events_sha;
DROP INDEX IF EXISTS plan_shadow_at;

-- 表ごとの rowid の最大の JSON（表の名前 → 数。毎時の突き合わせが書く。1 日の書き込みの見積もりの目印。src/d1-usage.ts）
ALTER TABLE reconcile_runs ADD COLUMN d1_rowids TEXT;
