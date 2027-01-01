-- plan の状態ごとの時間（plan の見直しの記録から、Issue ごとの時間を出し、状態ごとに中央値・件数・いちばん長いものを出す）
--
-- 何が分かるか:
--   決め方を plan に替えた後（Issue #136。docs/design/director.md）、Issue が plan の各状態（src/director/core/label-of.ts の PHASES）に
--   何ミリ秒居たか。人待ち（human-wait）は、理由（wait 列。answer・help など）ごとに分けた行も出す。
--
-- 読み方:
--   phase      状態の名前（done を除く 10 の状態）
--   wait       人待ちの理由。理由ごとに分けた行だけに入る（状態ごとの行は NULL）
--   issues     その状態に居た時間が出せた Issue の数（件数）
--   median_ms  Issue ごとの時間の中央値（ミリ秒）。件数が偶数のときは、真ん中の 2 つの平均
--   max_ms     いちばん長かった Issue の時間（ミリ秒）。max_issue がその Issue の番号
--   open_count 今その状態に居て、まだ終わっていない Issue の数（下の「前提」の 4）
--   行は、記録が 0 件でも 10 の状態の分が出る（issues が 0 で、中央値などは NULL）。
--   理由ごとの行は、記録にある理由の分だけ、human-wait の行の後に出る。
--
-- 前提:
--   1. plan_shadow の engine = 'plan' かつ outcome = 'ok' の行だけを使う（影の行・読めなかった行は使わない）。
--   2. 同じ Issue の行を at（同じなら rowid）で並べ、状態（phase。human-wait は wait も）が前の行と同じ行は、
--      区間を分けない（見直しは、状態が変わらなくても 1 行になるため）。区間は、状態が変わった行の時刻から、
--      同じ Issue の次に状態が変わった行の時刻まで。見直しの間の状態は、次の行まで同じと見なしている。
--   3. Issue が同じ状態に何度か入ったときは、終わった区間の時間を足して 1 つにする。
--      状態ごとの行では、human-wait の理由の違う区間も足す。
--   4. まだ終わっていない区間（Issue のいちばん新しい区間で、done 以外の状態のまま）は、時間に数えずに除く。
--      今の時刻までとして数えると、測るたびに値が変わるため（queries/phase-durations.sql の前提 3 と同じ）。
--      除いた数は open_count で出す。
--   5. done は区間にしない。記録は plan に替えた後からしか無い。時刻は UNIX 時刻のミリ秒。
WITH
-- 1 つのリポジトリだけを見るときは、scope の '*' を 'owner/name' に替える（'*' は全部。Issue #135。docs/design/repositories.md）
scope(pattern) AS (VALUES ('*')),
plan_rows AS (
  SELECT
    rowid AS rid,
    repository,
    issue,
    at,
    phase,
    CASE WHEN phase = 'human-wait' THEN wait END AS wait
  FROM plan_shadow
  WHERE engine = 'plan' AND outcome = 'ok' AND phase IS NOT NULL
    AND repository GLOB (SELECT pattern FROM scope)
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
    wait,
    at,
    LEAD(at) OVER (PARTITION BY repository, issue ORDER BY at, rid) AS ended_at
  FROM marked
  WHERE rn = 1 OR phase IS NOT prev_phase OR wait IS NOT prev_wait
),
closed AS (
  SELECT repository, issue, phase, wait, SUM(ended_at - at) AS ms
  FROM changes
  WHERE ended_at IS NOT NULL AND phase <> 'done'
  GROUP BY repository, issue, phase, wait
),
items AS (
  SELECT repository, issue, phase, NULL AS wait, SUM(ms) AS ms
  FROM closed
  GROUP BY repository, issue, phase
  UNION ALL
  SELECT repository, issue, phase, wait, ms
  FROM closed
  WHERE phase = 'human-wait' AND wait IS NOT NULL
),
ranked AS (
  SELECT
    phase,
    wait,
    repository,
    issue,
    ms,
    ROW_NUMBER() OVER (PARTITION BY phase, wait ORDER BY ms, repository, issue) AS rn,
    COUNT(*) OVER (PARTITION BY phase, wait) AS n
  FROM items
),
stats AS (
  SELECT
    phase,
    wait,
    MAX(n) AS issues,
    AVG(CASE WHEN rn IN ((n + 1) / 2, (n + 2) / 2) THEN ms END) AS median_ms,
    MAX(ms) AS max_ms,
    MAX(CASE WHEN rn = n THEN issue END) AS max_issue,
    MAX(CASE WHEN rn = n THEN repository END) AS max_repository
  FROM ranked
  GROUP BY phase, wait
),
opens AS (
  SELECT phase, NULL AS wait, COUNT(DISTINCT repository || '#' || issue) AS open_count
  FROM changes
  WHERE ended_at IS NULL AND phase <> 'done'
  GROUP BY phase
  UNION ALL
  SELECT phase, wait, COUNT(DISTINCT repository || '#' || issue) AS open_count
  FROM changes
  WHERE ended_at IS NULL AND phase = 'human-wait' AND wait IS NOT NULL
  GROUP BY phase, wait
),
phases(phase, sort_order) AS (
  VALUES
    ('refine-wait', 1),
    ('refining', 2),
    ('research-wait', 3),
    ('researching', 4),
    ('implement-wait', 5),
    ('implementing', 6),
    ('review-wait', 7),
    ('approve-wait', 8),
    ('fix-wait', 9),
    ('fixing', 10),
    ('human-wait', 11),
    ('human-driven', 12)
),
keys AS (
  SELECT phase, NULL AS wait, sort_order FROM phases
  UNION
  SELECT 'human-wait', wait, 11
  FROM changes
  WHERE phase = 'human-wait' AND wait IS NOT NULL
)
SELECT
  k.phase AS phase,
  k.wait AS wait,
  COALESCE(s.issues, 0) AS issues,
  s.median_ms AS median_ms,
  s.max_ms AS max_ms,
  s.max_issue AS max_issue,
  s.max_repository AS max_repository,
  COALESCE(o.open_count, 0) AS open_count
FROM keys k
LEFT JOIN stats s ON s.phase = k.phase AND s.wait IS k.wait
LEFT JOIN opens o ON o.phase = k.phase AND o.wait IS k.wait
ORDER BY k.sort_order, k.wait
