-- フェーズ別の時間を、tasks の種類・リスク・難しさで分けたもの
--
-- 何が分かるか:
--   phase-durations.sql と同じ時間（Issue ごと・フェーズごと）を、type・risk・difficulty の組ごとに、
--   中央値・件数・いちばん長いものに分けて出す。
--
-- 読み方:
--   列は phase-durations.sql と同じで、先頭に type・risk・difficulty が付く（open_count は付けない）。
--   ラベルが無い（NULL）ものと、tasks に 1 行も無い Issue は '(未設定)' にまとめる。
--   記録のある組だけが行になる（記録が 0 件なら、行も 0 件）。
--
-- 前提:
--   1. 区間の作り方・終わっていない区間を除くことは、phase-durations.sql と同じ（そちらのコメントを読む）。
--   2. 1 つの Issue には、tasks の中でいちばん新しい行（received_at が同じなら、後に入った行）の値を使う。
--      Issue の途中でラベルを付け替えたときは、いちばん新しい値の組にまとめる（時点ごとには分けない）。
--   3. tasks は、Issue の出来事（issues）を受けた行だけを写すので、Issue の出来事が 1 度も届いていなければ '(未設定)' になる。
WITH changes AS (
  SELECT
    issue,
    to_turn AS turn,
    at,
    LEAD(at) OVER (PARTITION BY issue ORDER BY at, rowid) AS ended_at
  FROM turn_transitions
  WHERE from_turn <> to_turn
),
closed AS (
  SELECT issue, turn, SUM(ended_at - at) AS ms
  FROM changes
  WHERE ended_at IS NOT NULL AND turn <> 'done'
  GROUP BY issue, turn
),
latest_task AS (
  SELECT issue, type, risk, difficulty
  FROM (
    SELECT
      issue,
      type,
      risk,
      difficulty,
      ROW_NUMBER() OVER (PARTITION BY issue ORDER BY received_at DESC, rowid DESC) AS rn
    FROM tasks
  )
  WHERE rn = 1
),
labeled AS (
  SELECT
    c.turn AS turn,
    c.issue AS issue,
    c.ms AS ms,
    COALESCE(t.type, '(未設定)') AS type,
    COALESCE(t.risk, '(未設定)') AS risk,
    COALESCE(t.difficulty, '(未設定)') AS difficulty
  FROM closed c
  LEFT JOIN latest_task t ON t.issue = c.issue
),
ranked AS (
  SELECT
    turn, type, risk, difficulty, issue, ms,
    ROW_NUMBER() OVER (PARTITION BY turn, type, risk, difficulty ORDER BY ms, issue) AS rn,
    COUNT(*) OVER (PARTITION BY turn, type, risk, difficulty) AS n
  FROM labeled
)
SELECT
  turn,
  CASE turn
    WHEN 'waiting' THEN '関門の待ち'
    WHEN 'ai' THEN '実装'
    WHEN 'outside' THEN 'レビューと CI の待ち'
    WHEN 'human' THEN '人の待ち'
  END AS phase,
  type,
  risk,
  difficulty,
  MAX(n) AS issues,
  AVG(CASE WHEN rn IN ((n + 1) / 2, (n + 2) / 2) THEN ms END) AS median_ms,
  MAX(ms) AS max_ms,
  MAX(CASE WHEN rn = n THEN issue END) AS max_issue
FROM ranked
GROUP BY turn, type, risk, difficulty
ORDER BY
  CASE turn WHEN 'waiting' THEN 1 WHEN 'ai' THEN 2 WHEN 'outside' THEN 3 ELSE 4 END,
  type, risk, difficulty
