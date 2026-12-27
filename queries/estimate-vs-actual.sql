-- 始める前の見立て（危険度・手間）ごとに、マージした後の実際（費用・時間・突き返し・戻しと直し）を並べる
--
-- 何が分かるか:
--   重く見立てた仕事ほど、実際にも費用・時間・突き返しが増えているか。見立てがどのくらい当たっているか。
--
-- 読み方（1 行 = リポジトリ・作り手・始める前の危険度・手間の組。NULL が先）:
--   driver           auto: 自動の回が commit を積んだ PR のある仕事・other: ほか（人と進めたセッションなど）
--   first_risk・first_effort
--                    Issue に最初に付いた見立て。NULL は見立てなし（Issue に結べない PR・ラベルの付かなかった Issue）
--   works            仕事の数。Issue ごとに 1 件（PR がいくつあっても 1 件）。Issue に結べない PR は、PR ごとに 1 件
--   pulls            その仕事でマージした PR の数の合計
--   reestimated      始める前とマージの時点で、危険度か手間が違う仕事の数
--   late             始める前の見立てが、着手より後に付いた仕事の数（後から埋めたもの。当たり外れを見るときは除く）
--   costed           費用の記録がある仕事の数。cost_* はこの中だけで出す（記録が無いものを 0 と数えない）
--   partial          費用の一部が欠けている仕事の数（自動の回の記録が無い）。実際はもっと高い
--   cost_median・cost_mean
--                    1 件の費用（米ドル。Claude Code の見積もりで、請求の額とは限らない）
--   hours_median・hours_mean
--                    着手から最後のマージまでの時間。着手は queries/pull-kpi.sql と同じ（自動の回が作った PR は、回が仕事を受け取った時刻、ほかは最初の commit の時刻）
--   returned_median・returned_mean
--                    レビューか SonarQube Cloud が不合格にした commit の数
--   troubled         マージした PR が、戻された・直しの原因と指された仕事の数
--
-- 前提:
--   1. 1 件ずつの値は、ビュー work_results（migrations/0055_pull_issues.sql）。ほかの切り口で見るときは、これを直に引く。
--   2. 自動の回の費用は、その Issue のすべての回を足す。人と進めたセッションの費用は、PR に結べた分だけ（queries/session-costs.sql）。
--   3. 人と進めたセッションは、1 件ずつの費用の分け方が粗いので、平均より中央値を見る。件数が少ない組は、どちらも当てにならない。
--   4. 突き返しと、最初の commit から数える時間は、pull_facts にある PR（記録を始めた日の 67 日前から後）だけ。
--   5. まだ開いている Issue も、PR が 1 つマージされていれば入る（後の PR で、費用と時間が増える）。
--   6. 1 つの仕事の PR の一部にだけ、セッションの費用や pull_facts の行があるときは、ある分だけを足す（少なく出る。partial には入らない）。
WITH
timed AS (SELECT *, (finished_at - started_at) / 3600000.0 AS hours FROM work_results),
ranked AS (
  SELECT *,
    first_risk IS NOT risk OR first_effort IS NOT effort AS moved,
    ROW_NUMBER() OVER (kind ORDER BY cost_usd IS NULL, cost_usd) AS cost_n,
    COUNT(cost_usd) OVER kind AS costs,
    ROW_NUMBER() OVER (kind ORDER BY hours IS NULL, hours) AS hours_n,
    COUNT(hours) OVER kind AS hour_count,
    ROW_NUMBER() OVER (kind ORDER BY returned IS NULL, returned) AS returned_n,
    COUNT(returned) OVER kind AS returns
  FROM timed
  WINDOW kind AS (PARTITION BY repository, driver, first_risk, first_effort)
)
SELECT
  repository,
  driver,
  first_risk,
  first_effort,
  COUNT(*) AS works,
  SUM(pulls) AS pulls,
  SUM(moved) AS reestimated,
  COALESCE(SUM(estimated_at > started_at), 0) AS late,
  COUNT(cost_usd) AS costed,
  SUM(cost_usd IS NOT NULL AND missing_runs > 0) AS partial,
  ROUND(AVG(CASE WHEN cost_n IN ((costs + 1) / 2, (costs + 2) / 2) THEN cost_usd END), 2) AS cost_median,
  ROUND(AVG(cost_usd), 2) AS cost_mean,
  ROUND(AVG(CASE WHEN hours_n IN ((hour_count + 1) / 2, (hour_count + 2) / 2) THEN hours END), 1) AS hours_median,
  ROUND(AVG(hours), 1) AS hours_mean,
  ROUND(AVG(CASE WHEN returned_n IN ((returns + 1) / 2, (returns + 2) / 2) THEN returned END), 1) AS returned_median,
  ROUND(AVG(returned), 1) AS returned_mean,
  SUM(troubled) AS troubled
FROM ranked
GROUP BY repository, driver, first_risk, first_effort
ORDER BY repository, driver, first_risk, first_effort
