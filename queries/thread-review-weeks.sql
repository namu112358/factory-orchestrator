-- 第三者役の判定を、別の AI が見直した結果の週ごとの集計（review_thread_reviews。migrations/0080_review_thread_reviews.sql・
-- 0088_thread_review_conclusions.sql）
--
-- 何が分かるか:
--   第三者役が、レビューのスレッドを閉じた・閉じなかった判定が、どれだけ妥当だったか。リポジトリをまたいだ合計も出す。
--
-- 読み方（1 行 = リポジトリ・判定した週・閉じたか。新しい週が先）:
--   repository   * は、全部のリポジトリの合計
--   week         判定した週の始まり（日本時間の月曜）
--   closed       1: 閉じた判定・0: 閉じなかった判定
--   reviewed     結論の出た数（valid + doubtful + unknown）
--   valid        妥当・doubtful: 疑わしい・unknown: 判断できない
--   valid_pct    reviewed のうち、妥当の割合（%）。reviewed が 0 なら NULL
--   undecided    どの方法でも結論を出せなかった数（割合に入れない）
--   waiting      まだ結論の無い数。0 でない週は、割合がまだ動く
--   median_min   対象にしてから第三者役が判定するまでの時間の中央値（分）。件数が偶数なら、真ん中の 2 つの平均
--
-- 前提:
--   見直す前に控えが替わったもの（failure が replaced）は数えない。見直しの行は 90 日で消えるので、古い週の数は減る。
WITH
each_row AS (
  SELECT CASE scope.value WHEN 1 THEN '*' ELSE r.repository END AS repo, r.week, r.closed,
    r.conclusion_state AS ended, r.conclusion,
    r.state = 'undecided' OR coalesce(r.conclusion_state = 'undecided', 0) AS undecided,
    (r.judged_at - t.found_at) / 60000.0 AS minutes
  FROM review_thread_reviews AS r
  CROSS JOIN json_each('[0, 1]') AS scope
  LEFT JOIN review_thread_targets AS t ON t.repository = r.repository AND t.thread = r.thread
    AND t.sha = r.sha AND t.last_reply = r.last_reply
  WHERE r.failure IS NOT 'replaced'
),
ranked AS (
  SELECT *,
    ROW_NUMBER() OVER (PARTITION BY repo, week, closed ORDER BY minutes IS NULL, minutes) AS rn,
    COUNT(minutes) OVER (PARTITION BY repo, week, closed) AS n
  FROM each_row
)
SELECT
  repo AS repository,
  date(week / 1000, 'unixepoch', '+9 hours') AS week,
  closed,
  COUNT(CASE WHEN ended = 'concluded' THEN 1 END) AS reviewed,
  COUNT(CASE WHEN conclusion = 'valid' THEN 1 END) AS valid,
  COUNT(CASE WHEN conclusion = 'doubtful' THEN 1 END) AS doubtful,
  COUNT(CASE WHEN conclusion = 'unknown' THEN 1 END) AS unknown,
  ROUND(100.0 * COUNT(CASE WHEN conclusion = 'valid' THEN 1 END)
    / NULLIF(COUNT(CASE WHEN ended = 'concluded' THEN 1 END), 0), 1) AS valid_pct,
  SUM(undecided) AS undecided,
  COUNT(CASE WHEN NOT undecided AND ended IS NOT 'concluded' THEN 1 END) AS waiting,
  ROUND(AVG(CASE WHEN rn IN ((n + 1) / 2, (n + 2) / 2) THEN minutes END), 1) AS median_min
FROM ranked
GROUP BY repo, ranked.week, closed
ORDER BY ranked.week DESC, repo, closed DESC;
