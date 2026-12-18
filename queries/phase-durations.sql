-- フェーズ別の時間（Issue ごとの時間を出し、フェーズごとに中央値・件数・いちばん長いものを出す）
--
-- 何が分かるか:
--   Issue が、各フェーズに何ミリ秒居たか。フェーズは、番（turn_transitions の to_turn）と次のとおり対応する。
--     waiting = 関門の待ち（待ちの番）  ai = 実装（AI の番）
--     outside = レビューと CI の待ち（外の番）  human = 人の待ち（人の番）
--
-- 読み方:
--   issues     そのフェーズに居た時間が出せた Issue の数（件数）
--   median_ms  Issue ごとの時間の中央値（ミリ秒）。件数が偶数のときは、真ん中の 2 つの平均
--   max_ms     いちばん長かった Issue の時間（ミリ秒）。max_issue がその Issue の番号
--   open_count 今そのフェーズに居て、まだ終わっていない Issue の数（下の「前提」の 3）
--   行は、記録が 0 件でも 4 フェーズ分が出る（issues が 0 で、中央値などは NULL）
--
-- 前提:
--   1. 区間は turn_transitions から作る。番が変わった行（from_turn <> to_turn）だけを見て、
--      その時刻から、同じ Issue の次に番が変わった時刻までを 1 区間とする。
--      番が同じで回だけ変わる行（期限切れの出し直し）は区間を分けない。
--      同じ時刻の行は、書いた順（rowid）に並べる。
--   2. Issue が同じフェーズに何度か入った（例: 外の番 → AI の番 → 外の番）ときは、終わった区間の時間を足して 1 つにする。
--   3. まだ終わっていない区間（Issue のいちばん新しい移りで、done 以外の番に入ったまま）は、時間に数えずに除く。
--      今の時刻までとして数えると、今も続く区間の分だけ中央値と最大が時刻とともに動き、測るたびに値が変わるため。
--      除いた数は open_count で出す。
--   4. 人の番は、最初の next:implement が付く前の分（Issue を作ってから）が記録に無いので、入る移りがあったものだけを数える。
--   5. done に入った後は区間にしない。時刻は UNIX 時刻のミリ秒。
WITH
-- 1 つのリポジトリだけを見るときは、scope の '*' を 'owner/name' に替える（'*' は全部。Issue #135。docs/design/repositories.md）
scope(pattern) AS (VALUES ('*')),
changes AS (
  SELECT
    repository,
    issue,
    to_turn AS turn,
    at,
    LEAD(at) OVER (PARTITION BY repository, issue ORDER BY at, rowid) AS ended_at
  FROM turn_transitions
  WHERE from_turn <> to_turn AND repository GLOB (SELECT pattern FROM scope)
),
closed AS (
  SELECT repository, issue, turn, SUM(ended_at - at) AS ms
  FROM changes
  WHERE ended_at IS NOT NULL AND turn <> 'done'
  GROUP BY repository, issue, turn
),
ranked AS (
  SELECT
    turn,
    repository,
    issue,
    ms,
    ROW_NUMBER() OVER (PARTITION BY turn ORDER BY ms, repository, issue) AS rn,
    COUNT(*) OVER (PARTITION BY turn) AS n
  FROM closed
),
stats AS (
  SELECT
    turn,
    MAX(n) AS issues,
    AVG(CASE WHEN rn IN ((n + 1) / 2, (n + 2) / 2) THEN ms END) AS median_ms,
    MAX(ms) AS max_ms,
    MAX(CASE WHEN rn = n THEN issue END) AS max_issue,
    MAX(CASE WHEN rn = n THEN repository END) AS max_repository
  FROM ranked
  GROUP BY turn
),
opens AS (
  SELECT turn, COUNT(DISTINCT repository || '#' || issue) AS open_count
  FROM changes
  WHERE ended_at IS NULL AND turn <> 'done'
  GROUP BY turn
),
phases(turn, label, sort_order) AS (
  VALUES
    ('waiting', '関門の待ち', 1),
    ('ai', '実装', 2),
    ('outside', 'レビューと CI の待ち', 3),
    ('human', '人の待ち', 4)
)
SELECT
  p.turn AS turn,
  p.label AS phase,
  COALESCE(s.issues, 0) AS issues,
  s.median_ms AS median_ms,
  s.max_ms AS max_ms,
  s.max_issue AS max_issue,
  s.max_repository AS max_repository,
  COALESCE(o.open_count, 0) AS open_count
FROM phases p
LEFT JOIN stats s ON s.turn = p.turn
LEFT JOIN opens o ON o.turn = p.turn
ORDER BY p.sort_order
