-- マージした PR の、自動でマージできたか・どれだけかかったか・何回突き返されたか（1 行 = PR。マージの新しい順）
--
-- 読み方:
--   merged_at_jst マージの時刻（日本時間）
--   auto          人が承認もマージもせずに入った（1）。人と AI が対話で作った PR も入る
--   unattended    AI の回が、人と対話せずに作った（1）。auto も 1 なら、作るところからマージまで無人
--   lead_minutes  着手からマージまで（分）。着手は、unattended なら回が仕事を受け取った時刻、ほかは最初の commit の時刻。分からなければ NULL
--   review_failed・sonar_failed
--                 レビュー・SonarQube Cloud が不合格にした commit の数
--   returned      どちらかが不合格にした commit の数（両方でも 1）
--   troubled      マージから 14 日の内に、戻されたか、直しの原因と指された（1）。14 日たつまでは、まだ増えうる。
--                 記録を始める（0043 を当てる）前にマージした PR の 0 は、「何も起きなかった」とは読めない
--
-- まとめ方:
--   自動マージ率は AVG(auto)、突き返しは AVG(returned)。何日も開いたままの PR が 1 つあると平均が大きく動くので、lead_minutes は中央値も見る。
--   費用は queries/pull-ledger.sql、配布の時刻は deploys の表にある。
--
-- 前提と数え方の理由は docs/design/records.md の「マージした PR の KPI」。
WITH
pushed AS (
  SELECT lower(v.repository) AS repository, v.pr, r.job, r.claimed_at,
    ROW_NUMBER() OVER (PARTITION BY lower(v.repository), v.pr ORDER BY v.seq) AS n
  FROM pr_revisions AS v
  LEFT JOIN runs AS r ON r.repository = v.repository AND r.issue = v.issue AND r.run = v.run
  WHERE v.run IS NOT NULL
),
makers AS (
  -- ほかの仕事が最初に積んだ PR は、人が作った PR を直しただけ
  SELECT repository, pr,
    MAX(n = 1 AND job IN ('implement', 'reassess')) AS unattended,
    MIN(claimed_at) AS claimed_at
  FROM pushed
  GROUP BY repository, pr
),
kpi AS (
  SELECT f.*,
    COALESCE(m.unattended, 0) AS unattended,
    CASE WHEN m.unattended = 1 THEN COALESCE(m.claimed_at, f.first_commit_at) ELSE f.first_commit_at END
      AS started_at
  FROM pull_facts AS f
  LEFT JOIN makers AS m ON m.repository = lower(f.repository) AND m.pr = f.pr
)
SELECT
  k.repository,
  k.pr,
  datetime(k.merged_at / 1000, 'unixepoch', '+9 hours') AS merged_at_jst,
  1 - k.by_person AS auto,
  k.unattended,
  ROUND(MAX(0, k.merged_at - k.started_at) / 60000.0, 1) AS lead_minutes,
  k.review_failed,
  k.sonar_failed,
  k.returned,
  EXISTS (
    SELECT 1 FROM pull_outcomes AS o
    WHERE lower(o.repository) = lower(k.repository) AND o.pr = k.pr
      AND o.kind IN ('reverted', 'caused-fix') AND o.at <= k.merged_at + 14 * 86400000
  ) AS troubled
FROM kpi AS k
ORDER BY k.merged_at DESC, k.repository, k.pr
