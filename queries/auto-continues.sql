-- 分けた PR の残りを、人に聞かずに続けた回数と費用
--
-- 何が分かるか:
--   PR がマージされた後、オーケストレーターが次の実装を自動で始めた（docs/design/director.md の「分けた PR の残り」）のはいつか、
--   その続きにいくらかかったか。
--
-- 読み方（1 行 = 1 回の続き。続きの数は行の数。repository・issue・at の昇順）:
--   at        続けると決めた時刻（UNIX 時刻のミリ秒）
--   after_run 続ける前の最後の回。続きの回は、これより後
--   runs      続きの回の数（実装のほかに、その PR の直しなども入る。まだ起動していなければ 0）
--   cost_usd  その回の費用の合計（米ドル。OTel の記録が無い回は 0 として足す）
--
-- 前提:
--   1. 見直しの記録（plan_shadow の engine = 'plan'）の actions に "continued":true がある行を数える。影（DIRECTOR_MODE が live でない間）の行も
--      入り、そのときは回が始まらない。
--   2. 続きの回は、次に続けると決めた・人待ち pr-merged に入った・Issue が閉じた、のうち最初のものの前まで。
--      その後に人が合図を付け直した回は入らない。
--   3. 費用の読み方は queries/cost-by-job.sql と同じ（ビュー run_costs）。
WITH marks AS (
  SELECT
    repository,
    issue,
    at,
    run,
    actions LIKE '%"continued":true%' AS continued,
    LEAD(run) OVER (PARTITION BY repository, issue ORDER BY at, rowid) AS until_run
  FROM plan_shadow
  WHERE engine = 'plan'
    AND outcome = 'ok'
    AND (actions LIKE '%"continued":true%' OR wait = 'pr-merged' OR phase = 'done')
)
SELECT
  m.repository AS repository,
  m.issue AS issue,
  m.at AS at,
  m.run AS after_run,
  COUNT(c.run) AS runs,
  ROUND(COALESCE(SUM(c.cost_usd), 0), 6) AS cost_usd
FROM marks AS m
LEFT JOIN run_costs AS c
  ON c.repository = m.repository
  AND c.issue = m.issue
  AND c.run > m.run
  AND (m.until_run IS NULL OR c.run <= m.until_run)
WHERE m.continued
GROUP BY m.repository, m.issue, m.at, m.run, m.until_run
ORDER BY m.repository, m.issue, m.at
