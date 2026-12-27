-- マージした PR のうち、戻された・直しを生んだ割合（危険度・手間・仕事ごと。pull_outcomes。migrations/0043_pull_outcomes.sql）
--
-- 何が分かるか:
--   自動の範囲（src/flow/core/flow.json の scope.auto）を広げてよいか。自動の回が作った PR と、人と進めた PR を並べる。
--
-- 読み方（1 行 = リポジトリ・作り手・仕事・危険度・手間の組。repository・driver・job・risk・effort の昇順。NULL が先）:
--   driver           auto: 自動の回が commit を積んだ PR・other: ほか（人と進めたセッションなど）
--   job              その PR を最初に積んだ回の仕事（other は NULL）
--   risk・effort     マージの時点の Issue のラベル（引き方は queries/pull-ledger.sql と同じ。結べない PR・ラベルの無い Issue は NULL）
--   merged           分母。マージから 14 日たった PR の数
--   reverted         マージから 14 日の内に戻された PR の数
--   caused_fix       マージから 14 日の内に作られた PR・Issue が、原因として指した PR の数
--   either           どちらかに当たる PR の数（両方でも 1 つ）
--   reverted_pct・caused_fix_pct
--                    merged に対する割合（%）
--
-- 前提:
--   1. 割合は下限。本文が名指ししたものだけを数えるので、書き漏れは入らない（docs/design/records.md）。
--   2. 件数が少ないうちは、0 件でも安全とは言えない。0 / 30 件なら本当の割合は 10% ほど、0 / 100 件なら 3% ほどまでありうる
--      （95% の信頼区間の上の端の目安。3 ÷ 件数）。
--   3. 同じ PR を指したものがいくつあっても 1 つと数える。
--   4. 14 日の始まりはマージの時刻、数える時刻は、指した PR・Issue が作られた時刻（at）。マージの前に作られたものも数える。
--   5. この記録を始める前にマージされた PR は、分母に入るのに、指したものは残っていない。始めた日（0043 を当てた日）より後だけを
--      見るときは、merged の WHERE に p.merged_at の下限を足す。
--   6. 版の PR（release-please）は除く。
WITH
span(ms) AS (VALUES (14 * 86400000)),
merged AS (
  SELECT p.repository, p.pr, p.issue, p.merged_at
  FROM pull_requests AS p, span
  WHERE p.merged_at <= CAST(strftime('%s', 'now') AS INTEGER) * 1000 - span.ms
    AND COALESCE(p.head_ref, '') NOT LIKE 'release-please--%'
),
first_runs AS (
  SELECT v.repository, v.pr, r.job,
    ROW_NUMBER() OVER (PARTITION BY v.repository, v.pr ORDER BY v.seq) AS n
  FROM pr_revisions AS v
  LEFT JOIN runs AS r ON r.repository = v.repository AND r.issue = v.issue AND r.run = v.run
  WHERE v.run IS NOT NULL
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
  CASE WHEN f.pr IS NULL THEN 'other' ELSE 'auto' END AS driver,
  f.job AS job,
  l.risk AS risk,
  l.effort AS effort,
  COUNT(*) AS merged,
  SUM(COALESCE(a.reverted, 0)) AS reverted,
  SUM(COALESCE(a.caused_fix, 0)) AS caused_fix,
  COUNT(a.pr) AS either,
  ROUND(100.0 * SUM(COALESCE(a.reverted, 0)) / COUNT(*), 1) AS reverted_pct,
  ROUND(100.0 * SUM(COALESCE(a.caused_fix, 0)) / COUNT(*), 1) AS caused_fix_pct
FROM merged AS m
LEFT JOIN first_runs AS f ON f.repository = m.repository AND f.pr = m.pr AND f.n = 1
LEFT JOIN labels AS l ON l.repository = m.repository AND l.pr = m.pr
LEFT JOIN after_merge AS a ON a.repository = m.repository AND a.pr = m.pr
GROUP BY 1, 2, 3, 4, 5
ORDER BY 1, 2, 3, 4, 5
