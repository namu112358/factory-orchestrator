-- 人待ちの理由ごとの件数と、自動の流れに戻るまでの時間（Issue #126。docs/holds.md）
--
-- 何が分かるか:
--   人の番に入った理由（出口の名前）ごとに、何回入り、そのうち何回が自動の流れ（待ち・AI・外の番）に戻り、何回が終わり
--   （マージ・閉じた）になり、何回がまだ人の番にいるか。戻ったものは、戻るまでの平均の分も出す。
--   戻らない理由が多い・戻るまでが長い理由は、戻る条件（src/core/hold.ts の表）を見直す材料になる。
--
-- 読み方:
--   hold                 人待ちの理由（src/core/hold.ts。0023_holds.sql より前の行は (unknown)）
--   entries              人の番に入った回数
--   returned             自動の流れに戻った回数（次の移りが waiting・ai・outside）
--   finished             終わった回数（次の移りが done）
--   still_human          まだ人の番にいる回数（次の移りが無い）
--   avg_return_minutes   戻ったものの、入ってから戻るまでの平均の分（戻ったものが無ければ NULL）
--
-- 前提:
--   1. 指揮が、番か回の番号か次の仕事が変わるたびに turn_transitions に 1 行を書き、人の番に入った行には理由（hold）を書く。
--   2. 人の番のまま仕事だけが替わった移り（human → human）は、入りにも出にも数えない。
--   3. 時刻は出来事の時刻（UNIX 時刻のミリ秒）。同じ時刻の移りは、書いた順に並べる。
WITH moves AS (
  SELECT
    issue,
    from_turn,
    to_turn,
    hold,
    at,
    LEAD(to_turn) OVER (PARTITION BY issue ORDER BY at, rowid) AS next_turn,
    LEAD(at) OVER (PARTITION BY issue ORDER BY at, rowid) AS next_at
  FROM turn_transitions
  WHERE NOT (from_turn = 'human' AND to_turn = 'human')
),
entries AS (
  SELECT COALESCE(hold, '(unknown)') AS hold, next_turn, next_at - at AS waited
  FROM moves
  WHERE to_turn = 'human'
)
SELECT
  hold,
  COUNT(*) AS entries,
  SUM(CASE WHEN next_turn IN ('waiting', 'ai', 'outside') THEN 1 ELSE 0 END) AS returned,
  SUM(CASE WHEN next_turn = 'done' THEN 1 ELSE 0 END) AS finished,
  SUM(CASE WHEN next_turn IS NULL THEN 1 ELSE 0 END) AS still_human,
  ROUND(
    AVG(CASE WHEN next_turn IN ('waiting', 'ai', 'outside') THEN waited END) / 60000.0,
    1
  ) AS avg_return_minutes
FROM entries
GROUP BY hold
ORDER BY entries DESC, hold;
