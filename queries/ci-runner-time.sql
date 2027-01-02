-- CI の実行機の時間（マージした PR 1 件あたり）と、PR の CI の待ち時間（この 8 週。1 行 = リポジトリと週）
--
-- 何が分かるか:
--   PR の CI やマージの列の試しを減らした前と後で、実行機の時間と待ち時間がどれだけ変わったか。
--
-- 読み方（新しい週から。週は UTC の月曜に始まる。いちばん新しい週は途中）:
--   week                       週の始まりの日
--   merged_prs                 その週にマージした PR の数
--   pr_minutes_per_merged      マージした PR 1 件あたりの、PR の CI の分。その週にマージした PR の、全部の版の合計を割ったもの
--   queue_minutes_per_merged   マージした PR 1 件あたりの、列の試しの分。その週に終わった試しの合計を、同じ数で割ったもの
--   pr_minutes・queue_minutes  割る前の合計
--   queue_trials               その週に終わった（閉じた）列の試しの数
--   waited                     待ち時間を測れた版（push）の数。週は、版を最初に見た時刻で決める
--   wait_p50_s・wait_p95_s     版を最初に見てから、最初の check が終わるまでの秒の、中央値（偶数なら真ん中の 2 つの平均）と
--                              95 パーセンタイル（小さい順に並べて、95% に届く最初の値）
--   no_check                   check の合否が無い版の数（取り消し・CI を省いた・まだ途中）。待ち時間には入らない
--
-- 前提:
--   1. 数えるのは ci.yml のジョブ（Dynamic CI・check・check-*・sonar）だけ。check_results にワークフローの名前は無いので、
--      ジョブの名前で選ぶ。違う名前のリポジトリでは 0 になる。CodeQL や PR の題の検査は入らない。
--   2. 時間は、ジョブの始まりから終わりまで。GitHub の請求は、ジョブごとに分へ切り上げるので、これより大きい。
--   3. 列の試しは、head_ref が mergify/merge-queue/ か trunk-merge/ で始まる PR（src/github/core/queue-pulls.ts）。
--      1 つの試しが複数の PR をまとめることがあり、元の PR に結ぶ記録は無いので、週の平均でしか出せない。その週にマージした PR が無ければ、*_per_merged は NULL。
--   4. 版の PR（release-please--）は、どの数にも入れない。マージせずに閉じた PR と開いている PR は、待ち時間にだけ入れる。
--   5. 待ち時間には、実行機が空くのを待つ時間も入る。流し直しで check が 2 つ以上あれば、最初に終わったものまで。
--   6. PR に結べないチェック（check_results.pr が NULL。main への push など）は数えない。
--   7. 30 日たったチェックは、毎日 0 時（UTC）の仕事が合計（check_day_totals・check_first_ends）に入れる。ここでは合計と、まだ
--      入れていない行を足して読む。入れた行（check_totaled に ID がある）は、check_results に残っていても生の行からは数えない。
--   8. 数えるジョブの条件は、合計を入れる側（src/reconcile/core/check-totals.ts の COUNTED_CHECK）と同じにする。条件を変えても、
--      もう合計に入った分は前の条件のまま。
WITH
since(weeks) AS (VALUES (8)),
from_(t) AS (
  SELECT CAST(strftime('%s', 'now', 'start of day', 'weekday 0', '-6 days', '-' || ((weeks - 1) * 7) || ' days') AS INTEGER) * 1000
  FROM since
),
pull AS MATERIALIZED (
  SELECT repository, pr, merged_at, closed_at,
    COALESCE(head_ref, '') LIKE 'mergify/merge-queue/%' OR COALESCE(head_ref, '') LIKE 'trunk-merge/%' AS queue
  FROM pull_requests
  WHERE COALESCE(head_ref, '') NOT LIKE 'release-please--%'
),
-- その週に済んだ PR と列の試し。1 件ごとに、全部の版のジョブの時間を足す
done AS (
  SELECT p.repository, p.queue,
    date(CASE WHEN p.queue THEN p.closed_at ELSE p.merged_at END / 1000, 'unixepoch', 'weekday 0', '-6 days') AS week,
    ((SELECT COALESCE(SUM(t.ms), 0) FROM check_day_totals AS t WHERE t.repository = p.repository AND t.pr = p.pr)
      + (SELECT COALESCE(SUM(MAX(c.completed_at - c.started_at, 0)), 0) FROM check_results AS c
        WHERE c.repository = p.repository AND c.pr = p.pr AND c.app_slug = 'github-actions'
          AND (c.name IN ('Dynamic CI', 'check', 'sonar') OR c.name GLOB 'check-*')
          AND NOT EXISTS (SELECT 1 FROM check_totaled AS k WHERE k.id = c.id))) / 60000.0 AS minutes
  FROM pull AS p, from_
  WHERE CASE WHEN p.queue THEN p.closed_at ELSE p.merged_at END >= from_.t
),
spent AS (
  SELECT repository, week, COUNT(*) FILTER (WHERE NOT queue) AS merged_prs, COUNT(*) FILTER (WHERE queue) AS queue_trials,
    COALESCE(SUM(minutes) FILTER (WHERE NOT queue), 0) AS pr_minutes,
    COALESCE(SUM(minutes) FILTER (WHERE queue), 0) AS queue_minutes
  FROM done GROUP BY repository, week
),
revision AS (
  SELECT v.repository, date(v.first_seen_at / 1000, 'unixepoch', 'weekday 0', '-6 days') AS week,
    -- 版より先にチェックの終わりが届くことがあるので、負にしない
    MAX((SELECT MIN(e.completed_at) FROM (
      SELECT f.completed_at FROM check_first_ends AS f
      WHERE f.repository = v.repository AND f.pr = v.pr AND f.sha = v.sha
      UNION ALL
      SELECT c.completed_at FROM check_results AS c
      WHERE c.repository = v.repository AND c.pr = v.pr AND c.sha = v.sha AND c.name = 'check'
        AND c.app_slug = 'github-actions' AND c.conclusion IN ('success', 'failure')
        AND NOT EXISTS (SELECT 1 FROM check_totaled AS k WHERE k.id = c.id)) AS e) - v.first_seen_at, 0) / 1000.0 AS wait_s
  FROM pull AS p JOIN pr_revisions AS v ON v.repository = p.repository AND v.pr = p.pr, from_
  WHERE NOT p.queue AND v.first_seen_at >= from_.t
),
ranked AS (
  SELECT repository, week, wait_s, COUNT(wait_s) OVER (PARTITION BY repository, week) AS n,
    ROW_NUMBER() OVER (PARTITION BY repository, week ORDER BY wait_s NULLS LAST) AS i
  FROM revision
),
waited AS (
  SELECT repository, week, COUNT(wait_s) AS waited, COUNT(*) - COUNT(wait_s) AS no_check,
    AVG(wait_s) FILTER (WHERE i IN ((n + 1) / 2, (n + 2) / 2)) AS p50,
    MAX(wait_s) FILTER (WHERE i = (n * 95 + 99) / 100) AS p95
  FROM ranked GROUP BY repository, week
),
weeks AS (SELECT repository, week FROM spent UNION SELECT repository, week FROM waited)
SELECT w.repository, w.week,
  COALESCE(s.merged_prs, 0) AS merged_prs,
  ROUND(s.pr_minutes / NULLIF(s.merged_prs, 0), 1) AS pr_minutes_per_merged,
  ROUND(s.queue_minutes / NULLIF(s.merged_prs, 0), 1) AS queue_minutes_per_merged,
  ROUND(COALESCE(s.pr_minutes, 0), 1) AS pr_minutes, ROUND(COALESCE(s.queue_minutes, 0), 1) AS queue_minutes,
  COALESCE(s.queue_trials, 0) AS queue_trials,
  COALESCE(t.waited, 0) AS waited, ROUND(t.p50) AS wait_p50_s, ROUND(t.p95) AS wait_p95_s,
  COALESCE(t.no_check, 0) AS no_check
FROM weeks AS w
LEFT JOIN spent AS s ON s.repository = w.repository AND s.week = w.week
LEFT JOIN waited AS t ON t.repository = w.repository AND t.week = w.week
ORDER BY w.week DESC, w.repository
