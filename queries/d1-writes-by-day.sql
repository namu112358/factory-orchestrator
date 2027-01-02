-- D1 に 1 日に書いた行（表と索引。Issue #271。docs/design/d1-writes.md）
--
-- 何が分かるか:
--   この 7 日（UTC の日ごと）に、どの表に何行入れ、索引の分を含めて何行書いたかの見積もり。D1 は索引に書いた行も「書いた行」と
--   数え、無料の枠は 1 日に 10 万行まで。どの表が枠を使っているか、減らした後にどれだけ減ったかを見る。
--
-- 読み方（1 行 = 日と表。day の新しい順、同じ日は writes の多い順。日ごとに table_name = '(total)' の行が 1 つ付く）:
--   day         日（UTC。'YYYY-MM-DD'）
--   table_name  表の名前（'(total)' はその日の合計）
--   rows        その日に入れた（と見られる）行の数
--   indexes     その表の索引の数（主キー・一意の制約の索引を含む。今の sqlite_master から数える。'(total)' は NULL）
--   writes      rows ×（1 + indexes）。索引を含めて書いた行の見積もり
--
-- 前提:
--   1. 行を入れた日は、行の時刻の列で決める（受けた時刻・記録の時刻。表ごとに下の inserted に書いた列）。check_results・reviews・
--      findings は GitHub や SonarQube Cloud の時刻（終わった・出した・付いた時刻）、runs は依頼の時刻、sessions は最初の記録の時刻なので、入れた日とずれることがある。
--   2. 行を書き換えた分（UPDATE・ON CONFLICT DO UPDATE。runs・pull_requests・sessions の書き直し・受け箱の渡せた印など）は入らない。
--      消した行（削除・作り直した表の前の行）も入らない。本当の数は Cloudflare のダッシュボードの D1 の Metrics（Rows written）で見る。
--      時刻の列が無い表（finding_reads・check_totaled）と、行を足した時刻を持たない合計の表（check_day_totals・
--      check_first_ends）も入らない。
--   3. 索引は、今ある索引で数える（消す前の日の分も、今の索引の数を掛ける）。条件付きの索引（WHERE の付いたもの）も、全部の行に
--      書いたとみなす（多めに出る）。
--   4. 表を全部読む（行の多い表は読む行が多い）。1 日に何度も流さない。今日の分だけなら GET /state の d1Writes が軽い。
--   5. D1 は UNION の項の数を絞るので、表ごとの日ごとの数を JSON にまとめてから行に戻す（counts → per_table）。
--      表を足したら、counts に 1 行足す（時刻の列を選ぶ）。
WITH
since(t) AS (SELECT (CAST(strftime('%s', 'now') AS INTEGER) / 86400 - 6) * 86400000),
-- 表ごとに { 日: 行の数 } の JSON
counts(doc) AS (
  SELECT json_object(
    'otel_events', (SELECT json_group_object(day, n) FROM (
      SELECT date(received_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM otel_events, since
      WHERE received_at >= since.t GROUP BY day)),
    'otel_metrics', (SELECT json_group_object(day, n) FROM (
      SELECT date(received_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM otel_metrics, since
      WHERE received_at >= since.t GROUP BY day)),
    'otel_spans', (SELECT json_group_object(day, n) FROM (
      SELECT date(received_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM otel_spans, since
      WHERE received_at >= since.t GROUP BY day)),
    'github_events', (SELECT json_group_object(day, n) FROM (
      SELECT date(received_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM github_events, since
      WHERE received_at >= since.t GROUP BY day)),
    'tasks', (SELECT json_group_object(day, n) FROM (
      SELECT date(received_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM tasks, since
      WHERE received_at >= since.t GROUP BY day)),
    'session_signals', (SELECT json_group_object(day, n) FROM (
      SELECT date(received_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM session_signals, since
      WHERE received_at >= since.t GROUP BY day)),
    'director_inbox', (SELECT json_group_object(day, n) FROM (
      SELECT date(received_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM director_inbox, since
      WHERE received_at >= since.t GROUP BY day)),
    'plan_shadow', (SELECT json_group_object(day, n) FROM (
      SELECT date(at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM plan_shadow, since
      WHERE at >= since.t GROUP BY day)),
    'turn_transitions', (SELECT json_group_object(day, n) FROM (
      SELECT date(at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM turn_transitions, since
      WHERE at >= since.t GROUP BY day)),
    'director_actions', (SELECT json_group_object(day, n) FROM (
      SELECT date(at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM director_actions, since
      WHERE at >= since.t GROUP BY day)),
    'director_stale_events', (SELECT json_group_object(day, n) FROM (
      SELECT date(at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM director_stale_events, since
      WHERE at >= since.t GROUP BY day)),
    'reconcile_runs', (SELECT json_group_object(day, n) FROM (
      SELECT date(started_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM reconcile_runs, since
      WHERE started_at >= since.t GROUP BY day)),
    'reconcile_fixes', (SELECT json_group_object(day, n) FROM (
      SELECT date(at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM reconcile_fixes, since
      WHERE at >= since.t GROUP BY day)),
    'routine_fires', (SELECT json_group_object(day, n) FROM (
      SELECT date(at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM routine_fires, since
      WHERE at >= since.t GROUP BY day)),
    'routine_fire_attempts', (SELECT json_group_object(day, n) FROM (
      SELECT date(called_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM routine_fire_attempts, since
      WHERE called_at >= since.t GROUP BY day)),
    'routine_claims', (SELECT json_group_object(day, n) FROM (
      SELECT date(received_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM routine_claims, since
      WHERE received_at >= since.t GROUP BY day)),
    'routine_dones', (SELECT json_group_object(day, n) FROM (
      SELECT date(received_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM routine_dones, since
      WHERE received_at >= since.t GROUP BY day)),
    'pair_runs', (SELECT json_group_object(day, n) FROM (
      SELECT date(received_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM pair_runs, since
      WHERE received_at >= since.t GROUP BY day)),
    'local_findings', (SELECT json_group_object(day, n) FROM (
      SELECT date(received_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM local_findings, since
      WHERE received_at >= since.t GROUP BY day)),
    'local_checks', (SELECT json_group_object(day, n) FROM (
      SELECT date(received_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM local_checks, since
      WHERE received_at >= since.t GROUP BY day)),
    'local_activities', (SELECT json_group_object(day, n) FROM (
      SELECT date(received_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM local_activities, since
      WHERE received_at >= since.t GROUP BY day)),
    'local_ci_checks', (SELECT json_group_object(day, n) FROM (
      SELECT date(received_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM local_ci_checks, since
      WHERE received_at >= since.t GROUP BY day)),
    'policy_proposals', (SELECT json_group_object(day, n) FROM (
      SELECT date(updated_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM policy_proposals, since
      WHERE updated_at >= since.t GROUP BY day)),
    'policy_approvals', (SELECT json_group_object(day, n) FROM (
      SELECT date(approved_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM policy_approvals, since
      WHERE approved_at >= since.t GROUP BY day)),
    'pull_outcomes', (SELECT json_group_object(day, n) FROM (
      SELECT date(received_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM pull_outcomes, since
      WHERE received_at >= since.t GROUP BY day)),
    'session_pulls', (SELECT json_group_object(day, n) FROM (
      SELECT date(at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM session_pulls, since
      WHERE at >= since.t GROUP BY day)),
    'session_works', (SELECT json_group_object(day, n) FROM (
      SELECT date(at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM session_works, since
      WHERE at >= since.t GROUP BY day)),
    'issue_label_runs', (SELECT json_group_object(day, n) FROM (
      SELECT date(updated_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM issue_label_runs, since
      WHERE updated_at >= since.t GROUP BY day)),
    'label_reviews', (SELECT json_group_object(day, n) FROM (
      SELECT date(updated_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM label_reviews, since
      WHERE updated_at >= since.t GROUP BY day)),
    'label_instructions', (SELECT json_group_object(day, n) FROM (
      SELECT date(changed_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM label_instructions, since
      WHERE changed_at >= since.t GROUP BY day)),
    'claude_keys', (SELECT json_group_object(day, n) FROM (
      SELECT date(updated_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM claude_keys, since
      WHERE updated_at >= since.t GROUP BY day)),
    'pull_risk_runs', (SELECT json_group_object(day, n) FROM (
      SELECT date(asked_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM pull_risk_runs, since
      WHERE asked_at >= since.t GROUP BY day)),
    'review_thread_targets', (SELECT json_group_object(day, n) FROM (
      SELECT date(found_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM review_thread_targets, since
      WHERE found_at >= since.t GROUP BY day)),
    'review_thread_judgments', (SELECT json_group_object(day, n) FROM (
      SELECT date(judged_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM review_thread_judgments, since
      WHERE judged_at >= since.t GROUP BY day)),
    'review_thread_reviews', (SELECT json_group_object(day, n) FROM (
      SELECT date(picked_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM review_thread_reviews, since
      WHERE picked_at >= since.t GROUP BY day)),
    'ask_routines', (SELECT json_group_object(day, n) FROM (
      SELECT date(updated_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM ask_routines, since
      WHERE updated_at >= since.t GROUP BY day)),
    'routine_asks', (SELECT json_group_object(day, n) FROM (
      SELECT date(fired_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM routine_asks, since
      WHERE fired_at >= since.t GROUP BY day)),
    'label_trials', (SELECT json_group_object(day, n) FROM (
      SELECT date(created_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM label_trials, since
      WHERE created_at >= since.t GROUP BY day)),
    'account_resumes', (SELECT json_group_object(day, n) FROM (
      SELECT date(created_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM account_resumes, since
      WHERE created_at >= since.t GROUP BY day)),
    'github_writes', (SELECT json_group_object(day, n) FROM (
      SELECT date(at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM github_writes, since
      WHERE at >= since.t GROUP BY day)),
    'status_writes', (SELECT json_group_object(day, n) FROM (
      SELECT date(at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM status_writes, since
      WHERE at >= since.t GROUP BY day)),
    'check_results', (SELECT json_group_object(day, n) FROM (
      SELECT date(COALESCE(completed_at, started_at) / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM check_results, since
      WHERE COALESCE(completed_at, started_at) >= since.t GROUP BY day)),
    'reviews', (SELECT json_group_object(day, n) FROM (
      SELECT date(submitted_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM reviews, since
      WHERE submitted_at >= since.t GROUP BY day)),
    'findings', (SELECT json_group_object(day, n) FROM (
      SELECT date(at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM findings, since
      WHERE at >= since.t GROUP BY day)),
    'pr_revisions', (SELECT json_group_object(day, n) FROM (
      SELECT date(first_seen_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM pr_revisions, since
      WHERE first_seen_at >= since.t GROUP BY day)),
    'runs', (SELECT json_group_object(day, n) FROM (
      SELECT date(requested_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM runs, since
      WHERE requested_at >= since.t GROUP BY day)),
    'sessions', (SELECT json_group_object(day, n) FROM (
      SELECT date(first_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM sessions, since
      WHERE first_at >= since.t GROUP BY day)),
    'slack_notices', (SELECT json_group_object(day, n) FROM (
      SELECT date(at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM slack_notices, since
      WHERE at >= since.t GROUP BY day)),
    'approval_waits', (SELECT json_group_object(day, n) FROM (
      SELECT date(entered_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM approval_waits, since
      WHERE entered_at >= since.t GROUP BY day)),
    'rejected_requests', (SELECT json_group_object(day, n) FROM (
      SELECT date(first_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM rejected_requests, since
      WHERE first_at >= since.t GROUP BY day))
  )
),
indexes(table_name, n) AS (
  SELECT tbl_name, COUNT(*) FROM sqlite_master WHERE type = 'index' GROUP BY tbl_name
),
per_table AS (
  SELECT d.key AS day, tb.key AS table_name, d.value AS rows, COALESCE(x.n, 0) AS indexes
  FROM counts, json_each(counts.doc) AS tb, json_each(tb.value) AS d
  LEFT JOIN indexes AS x ON x.table_name = tb.key
)
SELECT day, table_name, rows, indexes, rows * (1 + indexes) AS writes
FROM per_table
UNION ALL
SELECT day, '(total)', SUM(rows), NULL, SUM(rows * (1 + indexes))
FROM per_table
GROUP BY day
ORDER BY day DESC, writes DESC, table_name;
