-- plan の工程の時間（Issue ごと。plan の見直しの記録と、回・PR の表から）
--
-- 何が分かるか:
--   決め方を plan に替えた後（Issue #136。docs/director.md）、Issue ごとに、開発のどの工程で時間がかかったか。
--   使い方と読み方の注意は docs/plan-durations.md にある。
--
-- 読み方（1 行 = 1 Issue。plan_shadow に engine = 'plan' の行が 1 つでもある Issue。issue の昇順。時間はミリ秒。出せなければ NULL）:
--   first_at・first_phase  その Issue の、使える plan の行（前提 1）の最初の時刻と状態（記録の始まり）。
--                          plan に替える前からある Issue は、ここが refine-wait・implement-wait 以外になる
--   implement_wait_ms      implement-wait の区間の合計（着手の合図から起動の決めまで）
--   fire_ms                runs の requested_at → fired_at の合計（起動の決めから起動まで）
--   start_ms               runs の fired_at → claimed_at の合計（起動から着手まで）
--   implement_ms           job = 'implement' の回の claimed_at → ended_at の合計
--   fix_ms                 job = 'fix' の回の claimed_at → ended_at の合計
--   review_wait_ms         review-wait の区間の合計
--   approve_wait_ms        approve-wait の区間の合計
--   human_wait_ms          human-wait の区間の合計（理由を問わず足す。理由ごとは plan-durations-by-phase.sql）
--   fixes                  runs の job = 'fix' の回の数（無ければ 0）
--   total_ms               最初の implement-wait の行の時刻から、その後の pull_requests.merged_at（その Issue の
--                          いちばん早いもの）まで。マージが無ければ、その後の最初の done の行まで。どちらも無ければ NULL
--
-- 前提:
--   1. plan_shadow は engine = 'plan' かつ outcome = 'ok' の行だけを使う（影の行・読めなかった行は使わない）。
--   2. 区間の作り方は queries/plan-durations-by-phase.sql と同じ。同じ Issue の行を at（同じなら rowid）で並べ、
--      状態（phase。human-wait は wait も）が前の行と同じ行は区間を分けない。区間は、状態が変わった行の時刻から、
--      次に状態が変わった行の時刻まで。同じ状態に何度か入ったら、終わった区間を足す。
--   3. まだ終わっていない区間（Issue のいちばん新しい区間で、done 以外の状態のまま）は、時間に数えない。done は区間にしない。
--   4. runs の値は、両端の時刻がそろった回だけを足す（その Issue の回をすべて見る）。
--   5. 時刻は UNIX 時刻のミリ秒。
WITH plan_rows AS (
  SELECT
    rowid AS rid,
    repository,
    issue,
    at,
    phase,
    CASE WHEN phase = 'human-wait' THEN wait END AS wait
  FROM plan_shadow
  WHERE engine = 'plan' AND outcome = 'ok' AND phase IS NOT NULL
),
marked AS (
  SELECT
    rid,
    repository,
    issue,
    at,
    phase,
    wait,
    LAG(phase) OVER w AS prev_phase,
    LAG(wait) OVER w AS prev_wait,
    ROW_NUMBER() OVER w AS rn
  FROM plan_rows
  WINDOW w AS (PARTITION BY repository, issue ORDER BY at, rid)
),
changes AS (
  SELECT
    repository,
    issue,
    phase,
    at,
    LEAD(at) OVER (PARTITION BY repository, issue ORDER BY at, rid) AS ended_at
  FROM marked
  WHERE rn = 1 OR phase IS NOT prev_phase OR wait IS NOT prev_wait
),
phase_ms AS (
  SELECT
    repository,
    issue,
    SUM(CASE WHEN phase = 'implement-wait' THEN ended_at - at END) AS implement_wait_ms,
    SUM(CASE WHEN phase = 'review-wait' THEN ended_at - at END) AS review_wait_ms,
    SUM(CASE WHEN phase = 'approve-wait' THEN ended_at - at END) AS approve_wait_ms,
    SUM(CASE WHEN phase = 'human-wait' THEN ended_at - at END) AS human_wait_ms
  FROM changes
  WHERE ended_at IS NOT NULL AND phase <> 'done'
  GROUP BY repository, issue
),
firsts AS (
  SELECT repository, issue, at AS first_at, phase AS first_phase
  FROM marked
  WHERE rn = 1
),
starts AS (
  SELECT repository, issue, MIN(at) AS started_at
  FROM plan_rows
  WHERE phase = 'implement-wait'
  GROUP BY repository, issue
),
ends AS (
  SELECT
    s.repository,
    s.issue,
    s.started_at,
    (
      SELECT MIN(p.merged_at)
      FROM pull_requests p
      WHERE p.repository = s.repository AND p.issue = s.issue AND p.merged_at >= s.started_at
    ) AS merged_at,
    (
      SELECT MIN(d.at)
      FROM plan_rows d
      WHERE d.repository = s.repository AND d.issue = s.issue AND d.phase = 'done' AND d.at >= s.started_at
    ) AS done_at
  FROM starts s
),
run_ms AS (
  SELECT
    repository,
    issue,
    SUM(fired_at - requested_at) AS fire_ms,
    SUM(claimed_at - fired_at) AS start_ms,
    SUM(CASE WHEN job = 'implement' THEN ended_at - claimed_at END) AS implement_ms,
    SUM(CASE WHEN job = 'fix' THEN ended_at - claimed_at END) AS fix_ms,
    SUM(CASE WHEN job = 'fix' THEN 1 ELSE 0 END) AS fixes
  FROM runs
  GROUP BY repository, issue
),
issues AS (
  SELECT DISTINCT repository, issue FROM plan_shadow WHERE engine = 'plan'
)
SELECT
  i.repository AS repository,
  i.issue AS issue,
  f.first_at AS first_at,
  f.first_phase AS first_phase,
  p.implement_wait_ms AS implement_wait_ms,
  r.fire_ms AS fire_ms,
  r.start_ms AS start_ms,
  r.implement_ms AS implement_ms,
  r.fix_ms AS fix_ms,
  p.review_wait_ms AS review_wait_ms,
  p.approve_wait_ms AS approve_wait_ms,
  p.human_wait_ms AS human_wait_ms,
  COALESCE(r.fixes, 0) AS fixes,
  COALESCE(e.merged_at, e.done_at) - e.started_at AS total_ms
FROM issues i
LEFT JOIN firsts f ON f.repository = i.repository AND f.issue = i.issue
LEFT JOIN phase_ms p ON p.repository = i.repository AND p.issue = i.issue
LEFT JOIN run_ms r ON r.repository = i.repository AND r.issue = i.issue
LEFT JOIN ends e ON e.repository = i.repository AND e.issue = i.issue
ORDER BY i.repository, i.issue
