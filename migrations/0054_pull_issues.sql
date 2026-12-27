-- PR の本文の結びの行から引いた Issue と、始める前の見立て（危険度・手間）を PR に結ぶビュー（Issue #1103）。
-- ブランチの名前から Issue を引けない PR（人と進めたセッションなど）にも、見立てを出すため。
-- 配る順: 先にこのマイグレーションを当て、その後で Worker を配る。
CREATE TABLE IF NOT EXISTS pull_issues (
  repository TEXT NOT NULL,
  pr INTEGER NOT NULL,
  issue INTEGER NOT NULL,
  PRIMARY KEY (repository, pr, issue)
);

-- 1 行 = マージした PR と、それを結ぶ Issue（版の PR と、どの Issue にも結べない PR は出ない）。
-- ブランチの名前から引けた PR は、その Issue だけに結ぶ（自動の回の費用が、その Issue に付いているため）。
--   first_*: 最初に付いた見立て（始める前の見立て）・risk、effort: マージの時点の見立て。どちらもマージの後に付いたものは使わない
--   estimated_at: 最初の見立てがそろった時刻（危険度と手間の遅いほう）
CREATE VIEW IF NOT EXISTS pull_estimates AS
WITH linked AS (
  SELECT repository, pr, issue, merged_at FROM pull_requests
  WHERE merged_at IS NOT NULL AND issue IS NOT NULL
    AND COALESCE(head_ref, '') NOT LIKE 'release-please--%'
  UNION ALL
  SELECT p.repository, p.pr, i.issue, p.merged_at
  FROM pull_requests AS p
  JOIN pull_issues AS i ON i.repository = p.repository AND i.pr = p.pr
  WHERE p.merged_at IS NOT NULL AND p.issue IS NULL
    AND COALESCE(p.head_ref, '') NOT LIKE 'release-please--%'
)
SELECT
  l.repository,
  l.pr,
  l.issue,
  (SELECT t.risk FROM tasks AS t
   WHERE t.repository = l.repository AND t.issue = l.issue AND t.received_at <= l.merged_at
     AND t.risk IS NOT NULL
   ORDER BY t.received_at, t.rowid LIMIT 1) AS first_risk,
  (SELECT REPLACE(t.difficulty, 'effort:', '') FROM tasks AS t
   WHERE t.repository = l.repository AND t.issue = l.issue AND t.received_at <= l.merged_at
     AND t.difficulty IS NOT NULL
   ORDER BY t.received_at, t.rowid LIMIT 1) AS first_effort,
  (SELECT t.risk FROM tasks AS t
   WHERE t.repository = l.repository AND t.issue = l.issue AND t.received_at <= l.merged_at
   ORDER BY t.received_at DESC, t.rowid DESC LIMIT 1) AS risk,
  (SELECT REPLACE(t.difficulty, 'effort:', '') FROM tasks AS t
   WHERE t.repository = l.repository AND t.issue = l.issue AND t.received_at <= l.merged_at
   ORDER BY t.received_at DESC, t.rowid DESC LIMIT 1) AS effort,
  (SELECT COALESCE(MAX(t.risk_at, t.effort_at), t.risk_at, t.effort_at) FROM (
     SELECT
       MIN(CASE WHEN risk IS NOT NULL THEN received_at END) AS risk_at,
       MIN(CASE WHEN difficulty IS NOT NULL THEN received_at END) AS effort_at
     FROM tasks
     WHERE repository = l.repository AND issue = l.issue AND received_at <= l.merged_at
   ) AS t) AS estimated_at
FROM linked AS l;

-- 1 行 = マージした PR のある仕事（途中の、まだ開いている Issue も入る）。Issue ごとに 1 件（PR がいくつあっても 1 件）で、どの Issue にも結べない PR は、PR ごとに 1 件（issue が NULL）。
-- 1 つの PR が n 個の Issue に結ばれていれば、PR の費用と突き返しは n 等分する（合計が元の記録とそろうように）。
--   first_pr: いちばん番号の小さい PR・pulls: マージした PR の数・driver: 自動の回が commit を積んだ PR があれば auto、ほかは other
--   first_risk・first_effort: 始める前の見立て・risk・effort: 最後のマージの時点の見立て（NULL は見立てなし）
--   estimated_at: 始める前の見立てがそろった時刻。started_at より後なら、始めた後に付けたもの
--   cost_usd: Issue のすべての回と、PR に結べたセッションの費用（米ドルの見積もり。記録が無ければ 0 でなく NULL）
--   missing_runs: 費用の記録が無い自動の回の数（1 以上なら、cost_usd は実際より安い）
--   started_at: 最初の commit の時刻（pull_facts に無ければ NULL）・finished_at: 最後のマージの時刻
--   returned: レビューか SonarQube Cloud が不合格にした commit の数（pull_facts に無ければ NULL）
--   troubled: マージから 14 日の内に、戻された・直しの原因と指された（1）
CREATE VIEW IF NOT EXISTS work_results AS
WITH
works AS (
  SELECT
    p.repository,
    p.pr,
    p.merged_at,
    e.issue,
    COALESCE('issue-' || e.issue, 'pr-' || p.pr) AS work,
    1.0 / COUNT(*) OVER (PARTITION BY p.repository, p.pr) AS share,
    e.first_risk,
    e.first_effort,
    e.risk,
    e.effort,
    e.estimated_at
  FROM pull_requests AS p
  LEFT JOIN pull_estimates AS e ON e.repository = p.repository AND e.pr = p.pr
  WHERE p.merged_at IS NOT NULL AND COALESCE(p.head_ref, '') NOT LIKE 'release-please--%'
),
-- PR ごとに見立てを引いたので、同じ Issue でも PR によって違うことがある。始める前は最初の PR、終わりは最後の PR のものにする
estimates AS (
  SELECT DISTINCT repository, work,
    FIRST_VALUE(first_risk) OVER first_pull AS first_risk,
    FIRST_VALUE(first_effort) OVER first_pull AS first_effort,
    FIRST_VALUE(estimated_at) OVER first_pull AS estimated_at,
    LAST_VALUE(risk) OVER first_pull AS risk,
    LAST_VALUE(effort) OVER first_pull AS effort
  FROM works
  WINDOW first_pull AS (
    PARTITION BY repository, work ORDER BY merged_at, pr
    ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
  )
),
auto_costs AS (
  SELECT repository, 'issue-' || issue AS work,
    SUM(CASE WHEN api_requests > 0 THEN cost_usd END) AS cost,
    SUM(claimed_at IS NOT NULL AND api_requests = 0) AS missing
  FROM run_costs
  GROUP BY repository, issue
),
session_costs AS (
  SELECT repository, pr, cost_usd FROM session_pull_costs WHERE pr IS NOT NULL
),
driven AS (SELECT DISTINCT repository, pr FROM pr_revisions WHERE run IS NOT NULL),
troubles AS (
  SELECT DISTINCT o.repository, o.pr
  FROM pull_outcomes AS o
  JOIN pull_requests AS p ON p.repository = o.repository AND p.pr = o.pr
  WHERE o.at <= p.merged_at + 14 * 86400000
),
pulled AS (
  SELECT
    w.repository,
    w.work,
    MAX(w.issue) AS issue,
    MIN(w.pr) AS first_pr,
    COUNT(*) AS pulls,
    MAX(d.pr IS NOT NULL) AS auto,
    SUM(s.cost_usd * w.share) AS cost,
    MIN(f.first_commit_at) AS started_at,
    MAX(w.merged_at) AS finished_at,
    SUM(f.returned * w.share) AS returned,
    MAX(t.pr IS NOT NULL) AS troubled
  FROM works AS w
  LEFT JOIN driven AS d ON d.repository = w.repository AND d.pr = w.pr
  LEFT JOIN session_costs AS s ON s.repository = w.repository AND s.pr = w.pr
  LEFT JOIN pull_facts AS f ON f.repository = w.repository AND f.pr = w.pr
  LEFT JOIN troubles AS t ON t.repository = w.repository AND t.pr = w.pr
  GROUP BY w.repository, w.work
)
SELECT
  p.repository,
  p.issue,
  p.first_pr,
  CASE WHEN p.auto THEN 'auto' ELSE 'other' END AS driver,
  e.first_risk,
  e.first_effort,
  e.risk,
  e.effort,
  e.estimated_at,
  p.pulls,
  CASE WHEN a.cost IS NULL THEN p.cost ELSE a.cost + COALESCE(p.cost, 0) END AS cost_usd,
  COALESCE(a.missing, 0) AS missing_runs,
  p.started_at,
  p.finished_at,
  p.returned,
  p.troubled
FROM pulled AS p
JOIN estimates AS e ON e.repository = p.repository AND e.work = p.work
LEFT JOIN auto_costs AS a ON a.repository = p.repository AND a.work = p.work;
