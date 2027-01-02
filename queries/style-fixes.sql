-- 書き方の検査だけが落ちた直しの回を、短い進め方と今までの進め方で比べる（1 行 = リポジトリと進め方の組）
--
-- 何が分かるか:
--   docs/jobs/fix.md の「書き方の検査だけが落ちたときの短い進め方」で、1 回の費用が下がり、また落ちる割合が増えていないか。
--
-- 使い方:
--   period の始まりと終わり（UTC の日。終わりの日は入らない）を替えて、短い進め方を配る前と後の期間で流す。配る前の usual を、配った後の short と usual を合わせた値
--   （費用は cost_runs、率は fixed・rechecked で重み付け）と比べる。難しい回（安全の指摘など）は usual に残るので、short だけだと良く見えすぎる。
--
-- 読み方:
--   path         short: 書き直す役（factory-code）が動いた回・usual: ほか
--   runs         取られた回の数
--   cost_usd_avg・cost_runs
--                1 回の費用（米ドル。Claude Code の見積もり。サブエージェントも入る）の平均と、費用の分かる回の数
--   fixed        直して終えた（/done が fixed の）回の数。下の 2 つの率は、この中で見る
--   next_fix・next_fix_pct
--                同じ Issue の次の回も、直し（fix）か見直し（reassess）だった回の数と、fixed に対する割合
--   rechecked    その回が積んだ最後の版に、落ちていた検査の結果が 1 つでも出た回の数
--   same_check・same_check_pct
--                その版で、落ちていた検査のどれかがまた落ちた回の数と、rechecked に対する割合
--   分母が 0 の率と、費用の分かる回が無い平均は NULL
--
-- 前提:
--   1. 対象は、回を取った時刻に、その Issue のいちばん新しい版で落ちていたチェックが、3 つの検査だけだった直しの回。同じチェックが何度も
--      流れていれば、最後に始まったものだけを見る。直しの回が数えないチェック（/claim の答えの tools.uncounted）は除く。
--   2. 衝突・変更を求めるレビュー・commit status は見ないので、それも理由だった回が usual に混ざる。
--   3. 種類を general-purpose で呼んだ回と、役の記録（local_activities）が届かなかった回は usual に入る。commit の本文の
--      `直し方: 軽いモデル（…）` の行で確かめられる。
--   4. 期間の終わりに近い回は、次の回も検査の結果もまだ無いことがあり、率が低く出る。
WITH
period(since, until) AS (VALUES ('2000-01-01', '9999-12-31')),
style(name, app_slug) AS (
  VALUES
    ('CodeScene Code Health Review (main)', 'codescene-access'),
    ('Codacy Static Code Analysis', 'codacy-production'),
    ('SonarCloud Code Analysis', 'sonarqubecloud')
),
fixes AS MATERIALIZED (
  SELECT r.repository, r.issue, r.run, r.claimed_at, COALESCE(r.outcome = 'fixed', 0) AS fixed
  FROM runs AS r
  JOIN period AS p
  WHERE r.job = 'fix'
    AND r.claimed_at >= CAST(strftime('%s', p.since) AS INTEGER) * 1000
    AND r.claimed_at < CAST(strftime('%s', p.until) AS INTEGER) * 1000
),
-- 回を取ったときの版（pushed = 0）と、その回が積んだ版（pushed = 1）。どちらも、いちばん新しいもの（n = 1）を使う
versions AS (
  SELECT f.*, v.pr, v.sha, v.run IS f.run AS pushed,
    ROW_NUMBER() OVER (
      PARTITION BY f.repository, f.issue, f.run, v.run IS f.run ORDER BY v.first_seen_at DESC, v.pr DESC, v.seq DESC
    ) AS n
  FROM fixes AS f
  JOIN pr_revisions AS v ON v.repository = f.repository AND v.issue = f.issue
    AND (v.first_seen_at <= f.claimed_at OR v.run = f.run)
),
checks AS MATERIALIZED (
  SELECT v.repository, v.issue, v.run, v.fixed, v.pushed, c.name, c.app_slug,
    c.conclusion IN ('failure', 'timed_out')
      OR (c.app_slug = 'codacy-production' AND c.conclusion = 'action_required') AS failed,
    ROW_NUMBER() OVER (
      PARTITION BY v.repository, v.issue, v.run, v.pushed, c.name, c.app_slug ORDER BY c.started_at DESC, c.id DESC
    ) AS n
  FROM versions AS v
  JOIN check_results AS c ON c.repository = v.repository AND c.pr = v.pr AND c.sha = v.sha
  WHERE v.n = 1 AND (v.pushed OR c.completed_at <= v.claimed_at)
    AND COALESCE(c.app_slug, '') <> 'mergify'
    AND NOT (COALESCE(c.app_slug, '') = 'n-factory-orchestrator'
      AND c.name IN ('merge-approval', 'Trunk Merge Protection', 'checks-passed'))
),
target AS MATERIALIZED (
  SELECT c.repository, c.issue, c.run, c.fixed
  FROM checks AS c
  LEFT JOIN style AS s ON s.name = c.name AND s.app_slug = c.app_slug
  WHERE c.n = 1 AND c.failed AND NOT c.pushed
  GROUP BY c.repository, c.issue, c.run, c.fixed
  HAVING COUNT(*) = COUNT(s.name)
),
rechecks AS (
  SELECT b.repository, b.issue, b.run, MAX(a.failed) AS same_check
  FROM checks AS b
  JOIN checks AS a ON a.repository = b.repository AND a.issue = b.issue AND a.run = b.run
    AND a.name = b.name AND a.app_slug = b.app_slug AND a.pushed AND a.n = 1
  WHERE b.n = 1 AND b.failed AND NOT b.pushed AND b.fixed
  GROUP BY b.repository, b.issue, b.run
),
-- 回との結び方は、ビュー run_costs の run_sessions と同じ
linked AS (
  SELECT repository, issue, run, session_id FROM sessions WHERE issue IS NOT NULL AND run IS NOT NULL
  UNION
  SELECT c.repository, c.issue, c.run, c.session_id
  FROM routine_claims AS c
  JOIN sessions AS s ON s.session_id = c.session_id
  WHERE c.claimed = 1 AND (s.issue IS NULL OR s.run IS NULL)
),
short AS MATERIALIZED (
  SELECT DISTINCT t.repository, t.issue, t.run
  FROM target AS t
  JOIN linked AS l ON l.repository = t.repository AND l.issue = t.issue AND l.run = t.run
  JOIN otel_events AS e ON e.session_id = l.session_id AND e.name = 'claude_code.api_request'
  JOIN local_activities AS a ON a.repository = t.repository AND a.kind = 'agent' AND a.word = 'code'
    AND a.id = json_extract(e.attributes, '$.agent_id')
),
facts AS (
  SELECT t.repository, CASE WHEN s.run IS NULL THEN 'usual' ELSE 'short' END AS path, t.fixed,
    CASE WHEN c.api_requests > 0 THEN c.cost_usd END AS cost_usd,
    t.fixed AND COALESCE((SELECT n.job FROM runs AS n
      WHERE n.repository = t.repository AND n.issue = t.issue AND n.run > t.run
      ORDER BY n.run LIMIT 1) IN ('fix', 'reassess'), 0) AS next_fix,
    k.same_check
  FROM target AS t
  JOIN run_costs AS c ON c.repository = t.repository AND c.issue = t.issue AND c.run = t.run
  LEFT JOIN short AS s ON s.repository = t.repository AND s.issue = t.issue AND s.run = t.run
  LEFT JOIN rechecks AS k ON k.repository = t.repository AND k.issue = t.issue AND k.run = t.run
)
SELECT repository, path, COUNT(*) AS runs, ROUND(AVG(cost_usd), 6) AS cost_usd_avg, COUNT(cost_usd) AS cost_runs,
  SUM(fixed) AS fixed, SUM(next_fix) AS next_fix, ROUND(100.0 * SUM(next_fix) / NULLIF(SUM(fixed), 0), 1) AS next_fix_pct,
  COUNT(same_check) AS rechecked, COALESCE(SUM(same_check), 0) AS same_check,
  ROUND(100.0 * SUM(same_check) / NULLIF(COUNT(same_check), 0), 1) AS same_check_pct
FROM facts
GROUP BY repository, path
ORDER BY repository, path
