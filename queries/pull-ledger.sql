-- マージした PR の台帳（1 行 = PR。いくらかかり、何回直し、マージの後どうなったか）
--
-- 何が分かるか:
--   自動の回の PR（費用は run_costs）と、人と進めた PR（費用は session_pull_costs）を、同じ列で並べる。
--   割合は queries/pull-outcomes.sql、PR に結べなかった費用は queries/session-costs.sql・cost-by-job.sql で出す。
--
-- 読み方（マージの新しい順）:
--   driver       auto: 自動の回が commit を積んだ PR・other: ほか（人と進めたセッションなど）
--   job          その PR を最初に積んだ回の仕事（other は NULL）
--   risk・effort マージの時点の Issue のラベル。Issue は、ブランチの名前か、本文の結びの行から引く。いくつもあれば、いちばん重いもの
--                （どの Issue にも結べない PR・ラベルの無い Issue は NULL）
--   cost_usd     Claude Code が見積もった費用（米ドル）。請求の額とは限らない。記録が無ければ 0 でなく NULL
--   named_usd・same_work_usd・later_work_usd・time_only_usd
--                cost_usd のうち、人と進めたセッションの分だけの、PR に結んだ根拠ごとの内訳。named: 名指し・same_work: 申告した作業の中で
--                作った PR・later_work: 申告した作業の、後の作業で作った PR（推定）・time_only: 申告が無く、時刻だけ（推定）。
--                詳しくは queries/session-costs.sql。セッションの費用が無い PR では NULL。cost_from が both の行では、
--                自動の回の分が入らないので、足しても cost_usd にならない
--   tokens       やりとりしたトークンの全部（キャッシュの読み書きも）。cached_tokens: そのうち、単価の安いキャッシュの読み取り。
--                どちらも、記録が無ければ NULL
--   cost_from    費用の出どころ。runs: 自動の回・sessions: 人と進めたセッション・both: 両方・
--                no-otel: 自動の回が積んだ PR だが、OTel の記録が無い・unlinked: 回にもセッションにも結べない（OTel の値を置いていない環境、
--                POST /pull を通さずに作った PR、記録を始める前の PR）
--   missing_runs その Issue で取られた回のうち、OTel の記録が無いものの数。1 以上なら、cost_usd は実際より安い（人のセッションの分は、
--                欠けていても分からない）
--   fix_runs     その PR に commit を積んだ、直しの回（fix）の数
--   reverted・caused_fix
--                マージから 14 日の内に、戻された・直しの原因と指された（1）。書き漏れは入らない（docs/design/records.md）
--   settled      マージから 14 日たった（1）。0 の行の reverted・caused_fix は、まだ増えうる
--
-- 前提:
--   1. 自動の回の費用は、その Issue のすべての回（見立て・見直し・PR にならなかった回も）を足し、同じ Issue からマージした PR が n 個なら
--      n 等分する。まだどの PR もマージしていない Issue の費用は、どの行にも出ない。
--   2. 人と進めたセッションの費用は、どの PR のために使ったかを時刻で分けてある（queries/session-costs.sql）。
--   3. 版の PR（release-please）は除く。
--   4. 戻された・直しを生んだの記録を始める（0043 を当てる）前にマージした PR は、指したものが残っていないことがある。その行の
--      reverted・caused_fix の 0 は「何も起きなかった」とは読めない。
WITH
span(ms) AS (VALUES (14 * 86400000)),
merged AS (
  SELECT repository, pr, issue, merged_at
  FROM pull_requests
  WHERE merged_at IS NOT NULL AND COALESCE(head_ref, '') NOT LIKE 'release-please--%'
),
pushed AS (
  SELECT v.repository, v.pr, v.run, r.job, MIN(v.seq) AS seq
  FROM pr_revisions AS v
  LEFT JOIN runs AS r ON r.repository = v.repository AND r.issue = v.issue AND r.run = v.run
  WHERE v.run IS NOT NULL
  GROUP BY v.repository, v.pr, v.run, r.job
),
drivers AS (
  SELECT
    repository,
    pr,
    job,
    SUM(COALESCE(job = 'fix', 0)) OVER (PARTITION BY repository, pr) AS fix_runs,
    ROW_NUMBER() OVER (PARTITION BY repository, pr ORDER BY seq) AS n
  FROM pushed
),
labels AS (
  SELECT DISTINCT repository, pr,
    FIRST_VALUE(risk) OVER (
      PARTITION BY repository, pr
      ORDER BY CASE risk WHEN 'minor' THEN 1 WHEN 'moderate' THEN 2 WHEN 'severe' THEN 3 WHEN 'critical' THEN 4 ELSE 0 END DESC
    ) AS risk,
    FIRST_VALUE(effort) OVER (
      PARTITION BY repository, pr
      ORDER BY CASE effort WHEN 'low' THEN 1 WHEN 'medium' THEN 2 WHEN 'high' THEN 3 WHEN 'huge' THEN 4 ELSE 0 END DESC
    ) AS effort
  FROM pull_estimates
),
issue_costs AS (
  SELECT
    repository,
    issue,
    SUM(CASE WHEN api_requests > 0 THEN cost_usd END) AS cost_usd,
    NULLIF(SUM(CASE WHEN api_requests > 0
      THEN input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens END), 0) AS tokens,
    SUM(CASE WHEN api_requests > 0 THEN cache_read_tokens END) AS cached_tokens,
    SUM(claimed_at IS NOT NULL AND api_requests = 0) AS missing_runs
  FROM run_costs
  GROUP BY repository, issue
),
auto_costs AS (
  SELECT m.repository, m.pr, c.missing_runs,
    c.cost_usd / COUNT(*) OVER same_issue AS cost_usd,
    c.tokens / COUNT(*) OVER same_issue AS tokens,
    c.cached_tokens / COUNT(*) OVER same_issue AS cached_tokens
  FROM merged AS m
  JOIN issue_costs AS c ON c.repository = m.repository AND c.issue = m.issue
  WINDOW same_issue AS (PARTITION BY m.repository, m.issue)
),
session_costs AS (
  SELECT repository, pr, cost_usd, named_usd, same_work_usd, later_work_usd, time_only_usd,
    NULLIF(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(cache_read_tokens, 0)
      + COALESCE(cache_creation_tokens, 0), 0) AS tokens,
    cache_read_tokens AS cached_tokens
  FROM session_pull_costs
  WHERE pr IS NOT NULL
),
after_merge AS (
  SELECT m.repository, m.pr,
    MAX(o.kind = 'reverted') AS reverted,
    MAX(o.kind = 'caused-fix') AS caused_fix
  FROM merged AS m
  JOIN span
  JOIN pull_outcomes AS o
    ON o.repository = m.repository AND o.pr = m.pr AND o.at <= m.merged_at + span.ms
  GROUP BY m.repository, m.pr
)
SELECT
  m.repository AS repository,
  m.pr AS pr,
  m.issue AS issue,
  datetime(m.merged_at / 1000, 'unixepoch') AS merged_at_utc,
  CASE WHEN d.pr IS NULL THEN 'other' ELSE 'auto' END AS driver,
  d.job AS job,
  l.risk AS risk,
  l.effort AS effort,
  CASE
    WHEN a.cost_usd IS NULL AND s.cost_usd IS NULL THEN NULL
    ELSE ROUND(COALESCE(a.cost_usd, 0) + COALESCE(s.cost_usd, 0), 6)
  END AS cost_usd,
  s.named_usd AS named_usd,
  s.same_work_usd AS same_work_usd,
  s.later_work_usd AS later_work_usd,
  s.time_only_usd AS time_only_usd,
  CASE
    WHEN a.tokens IS NULL AND s.tokens IS NULL THEN NULL
    ELSE COALESCE(a.tokens, 0) + COALESCE(s.tokens, 0)
  END AS tokens,
  CASE
    WHEN a.tokens IS NULL AND s.cached_tokens IS NULL THEN NULL
    ELSE COALESCE(a.cached_tokens, 0) + COALESCE(s.cached_tokens, 0)
  END AS cached_tokens,
  CASE
    WHEN a.cost_usd IS NOT NULL AND s.pr IS NOT NULL THEN 'both'
    WHEN a.cost_usd IS NOT NULL THEN 'runs'
    WHEN s.pr IS NOT NULL THEN 'sessions'
    WHEN d.pr IS NOT NULL THEN 'no-otel'
    ELSE 'unlinked'
  END AS cost_from,
  COALESCE(a.missing_runs, 0) AS missing_runs,
  COALESCE(d.fix_runs, 0) AS fix_runs,
  COALESCE(o.reverted, 0) AS reverted,
  COALESCE(o.caused_fix, 0) AS caused_fix,
  m.merged_at + span.ms <= CAST(strftime('%s', 'now') AS INTEGER) * 1000 AS settled
FROM merged AS m
JOIN span
LEFT JOIN drivers AS d ON d.repository = m.repository AND d.pr = m.pr AND d.n = 1
LEFT JOIN labels AS l ON l.repository = m.repository AND l.pr = m.pr
LEFT JOIN auto_costs AS a ON a.repository = m.repository AND a.pr = m.pr
LEFT JOIN session_costs AS s ON s.repository = m.repository AND s.pr = m.pr
LEFT JOIN after_merge AS o ON o.repository = m.repository AND o.pr = m.pr
ORDER BY m.merged_at DESC, m.repository, m.pr
