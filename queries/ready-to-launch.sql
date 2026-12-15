-- 合図から着手までの時間（status:ready が付いた出来事から、AI の番に移るまで）の中央値
--
-- 何が分かるか:
--   status:ready が付いた出来事（github_events）の受けた時刻から、関門を通って AI の番になり、
--   起動を頼む（director_actions の fire・reason = 'gate'）時刻までの時間。合格の線は中央値で 2 分以内（120000 ミリ秒）。
--
-- 読み方（1 行だけ返る。記録が 0 件でも 1 行）:
--   ready_events      status:ready が付いた出来事の数
--   launched          その後に起動の記録があり、時間が出せた数
--   not_yet_launched  まだ起動の記録が無い数（関門の空き待ち・外された・まだ処理中のもの）。時間には数えない
--   median_ms         時間の中央値（ミリ秒。偶数件のときは真ん中の 2 つの平均）。launched が 0 なら NULL
--   max_ms            いちばん長かった時間（ミリ秒）
--
-- 前提:
--   1. 今は影なので、終わりは「実際に着手した時刻」ではなく「起動を頼むはずだった時刻」（fire の at）。
--      実際に Routine が回を取った時刻（claim）までは、回の番号付きの claim の記録が無いので測れない。
--   2. 1 つの出来事には、その時刻以降で、同じ Issue の次の status:ready が付く出来事より前にある、いちばん早い fire だけを結ぶ。
--   3. status:ready が付いても番が動かなかった場合（人が直し待ちの間など）は、後の fire に結ばれて長めに出ることがある。
--   4. 始まりは受けた時刻（Worker が受けた時刻）で、GitHub 側でラベルを付けた時刻ではない。時刻は UNIX 時刻のミリ秒。
WITH readies AS (
  SELECT
    issue,
    received_at AS ready_at,
    LEAD(received_at) OVER (PARTITION BY issue ORDER BY received_at, rowid) AS next_ready_at
  FROM github_events
  WHERE event = 'issues' AND action = 'labeled' AND label = 'status:ready'
),
paired AS (
  SELECT
    r.issue AS issue,
    r.ready_at AS ready_at,
    (
      SELECT MIN(a.at)
      FROM director_actions a
      WHERE a.issue = r.issue
        AND a.type = 'fire'
        AND a.reason = 'gate'
        AND a.at >= r.ready_at
        AND (r.next_ready_at IS NULL OR a.at < r.next_ready_at)
    ) AS fire_at
  FROM readies r
),
waits AS (
  SELECT fire_at - ready_at AS ms
  FROM paired
  WHERE fire_at IS NOT NULL
),
ranked AS (
  SELECT ms, ROW_NUMBER() OVER (ORDER BY ms) AS rn, COUNT(*) OVER () AS n
  FROM waits
)
SELECT
  (SELECT COUNT(*) FROM paired) AS ready_events,
  COUNT(ms) AS launched,
  (SELECT COUNT(*) FROM paired WHERE fire_at IS NULL) AS not_yet_launched,
  AVG(CASE WHEN rn IN ((n + 1) / 2, (n + 2) / 2) THEN ms END) AS median_ms,
  MAX(ms) AS max_ms
FROM ranked
