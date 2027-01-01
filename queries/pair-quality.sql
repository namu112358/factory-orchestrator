-- 2 体で実装した PR と、1 体で実装した PR の、費用・直しの回数・戻された数（1 行 = リポジトリ・手間・2 体の終わり方の組）
-- 何が分かるか: 2 体分の費用に見合うだけ、直しや戻しが減っているか。数え方は queries/pull-quality-by-model.sql に合わせる。
-- 比べる前に:
--   1. 手間の違う行を比べない。難しい Issue ほど 2 体になるので、全体では 2 体のほうが高く・悪く出る。
--   2. 同じ手間の中でも、2 体の側に難しい Issue が偏りうる。条件に当たったのに設定が切で 1 体だった回は、この記録では見分けられない。
--      効き目は、同じ Issue で比べる試し（Issue #2381）の結果と合わせて見る。
--   3. 件数が少ないうちは、数件の差を実力の差と読まない。0 / 30 件でも、本当の割合は 10% ほどまでありうる（3 ÷ 件数が目安）。
--   4. 残るのは pr-created で終えた回だけ。2 体とも失敗して PR を作らなかった回は、どの行にも出ない。
-- 読み方:
--   effort       PR の終わり（開いていれば今）の時点の、Issue の手間のラベル。無ければ NULL
--   result       picked（2 体から選んだ）・one-failed（片方が失敗した）・time-limit（上限で 1 体に戻した）。1 体の PR は NULL。
--                one-failed・time-limit は、2 体分の費用でも、できあがりは 1 体のもの。unreadable は、2 体だったが結果の語が
--                読めなかった PR で、どちらの側とも比べず、prs だけを出す（ほかは NULL）
--   prs・merged  PR の数と、そのうちマージした数
--   settled      マージから 14 日たった PR の数。merged より少なければ、reverted・caused_fix はまだ増えうる
--   cost_usd_median  マージした PR 1 件の費用（米ドル。Claude Code の見積もり）の中央値。費用の分かる PR（cost_prs）が 0 件なら NULL
--   fix_runs     PR に commit を積んだ、直しの回（fix）の数。件数の違う行は、prs で割って比べる
--   reverted・caused_fix  マージから 14 日の内に、戻された PR・直しの原因と指された PR の数
-- 前提:
--   1. 入れるのは、回の付いた最初の版を積んだ回の仕事が implement の PR。作り直し（reassess）は、前の回の費用も背負って高く出るので除く。
--      版・依存の更新・マージの列の PR も除く。
--   2. 1 体の側は、そのリポジトリで最初の 2 体の PR（unreadable を除く）より後に開いた PR だけ（手順や検査の違う昔と比べない）。無ければ全部出す。
--   3. 費用は、Issue の全部の回の分を、マージした PR で等分する。前の回が 2 体なら後の 1 体の PR にも混ざる。OTel の無い回は入らない。
WITH
pushed AS MATERIALIZED (
  SELECT v.repository, v.pr, v.issue, v.run, r.job, MIN(v.seq) AS seq
  FROM pr_revisions AS v
  LEFT JOIN runs AS r ON r.repository = v.repository AND r.issue = v.issue AND r.run = v.run
  WHERE v.run IS NOT NULL
  GROUP BY v.repository, v.pr, v.issue, v.run, r.job
),
makers AS (
  SELECT *, ROW_NUMBER() OVER (PARTITION BY repository, pr ORDER BY seq) AS n FROM pushed
),
made AS (
  SELECT p.repository, p.pr, p.opened_at, p.merged_at, d.result,
    MIN(CASE WHEN d.result <> 'unreadable' THEN p.opened_at END) OVER (PARTITION BY p.repository) AS first_pair_at,
    (SELECT REPLACE(t.difficulty, 'effort:', '') FROM tasks AS t
     WHERE t.repository = p.repository AND t.issue = p.issue AND t.received_at <= COALESCE(p.merged_at, p.closed_at, unixepoch() * 1000)
     ORDER BY t.received_at DESC, t.rowid DESC LIMIT 1) AS effort
  FROM pull_requests AS p
  JOIN makers AS m ON m.repository = p.repository AND m.pr = p.pr AND m.n = 1
  LEFT JOIN pair_runs AS d ON d.repository = m.repository AND d.issue = m.issue AND d.run = m.run
  WHERE m.job = 'implement'
    AND COALESCE(p.head_ref, '') NOT LIKE 'release-please--%'
    AND COALESCE(p.head_ref, '') NOT LIKE 'mergify/%'
    AND COALESCE(p.head_ref, '') NOT LIKE 'dependabot/%'
),
target AS MATERIALIZED (
  SELECT * FROM made WHERE result IS NOT NULL OR first_pair_at IS NULL OR opened_at > first_pair_at
),
fixes AS (
  SELECT repository, pr, SUM(COALESCE(job = 'fix', 0)) AS fix_runs FROM pushed GROUP BY repository, pr
),
issue_costs AS (
  SELECT repository, issue, SUM(CASE WHEN api_requests > 0 THEN cost_usd END) AS cost_usd
  FROM run_costs GROUP BY repository, issue
),
costs AS (
  SELECT m.repository, m.pr, c.cost_usd / COUNT(*) OVER (PARTITION BY m.repository, m.issue) AS cost_usd
  FROM pull_requests AS m
  JOIN issue_costs AS c ON c.repository = m.repository AND c.issue = m.issue
  WHERE m.merged_at IS NOT NULL AND COALESCE(m.head_ref, '') NOT LIKE 'release-please--%'
),
after_merge AS (
  SELECT t.repository, t.pr, MAX(o.kind = 'reverted') AS reverted, MAX(o.kind = 'caused-fix') AS caused_fix
  FROM target AS t
  JOIN pull_outcomes AS o ON o.repository = t.repository AND o.pr = t.pr AND o.at <= t.merged_at + 14 * 86400000
  GROUP BY t.repository, t.pr
),
-- 中央値のための順番。値の無い PR は後ろに置き、数に入れない
ranked AS (
  SELECT t.repository, t.effort, t.result, t.merged_at, t.merged_at + 14 * 86400000 <= unixepoch() * 1000 AS settled,
    f.fix_runs, o.reverted, o.caused_fix, c.cost_usd,
    ROW_NUMBER() OVER (PARTITION BY t.repository, t.effort, t.result ORDER BY c.cost_usd IS NULL, c.cost_usd) AS cost_n,
    COUNT(c.cost_usd) OVER (PARTITION BY t.repository, t.effort, t.result) AS cost_prs
  FROM target AS t
  JOIN fixes AS f ON f.repository = t.repository AND f.pr = t.pr
  LEFT JOIN costs AS c ON c.repository = t.repository AND c.pr = t.pr
  LEFT JOIN after_merge AS o ON o.repository = t.repository AND o.pr = t.pr
  WHERE t.result IS NOT 'unreadable'
)
SELECT repository, effort, result,
  COUNT(*) AS prs,
  COUNT(merged_at) AS merged,
  SUM(COALESCE(settled, 0)) AS settled,
  ROUND(AVG(CASE WHEN cost_n IN ((cost_prs + 1) / 2, (cost_prs + 2) / 2) THEN cost_usd END), 6) AS cost_usd_median,
  MAX(cost_prs) AS cost_prs,
  SUM(fix_runs) AS fix_runs,
  SUM(COALESCE(reverted, 0)) AS reverted,
  SUM(COALESCE(caused_fix, 0)) AS caused_fix
FROM ranked
GROUP BY repository, effort, result
UNION ALL
SELECT repository, effort, result, COUNT(*), NULL, NULL, NULL, NULL, NULL, NULL, NULL
FROM target WHERE result = 'unreadable' GROUP BY repository, effort, result
ORDER BY repository, effort, result NULLS LAST
