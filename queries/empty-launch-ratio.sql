-- 空振りの起動の割合（起動したセッションのうち、その回を取れなかったものの割合）
--
-- 何が分かるか:
--   実装の起動（routine_fire_attempts の result = 'fired'・job = 'implement'）のうち、
--   その回（Issue・回）を取れた /claim（routine_claims の claimed = 1）に結べなかった起動の割合。合格の線は 5% 以下。
--
-- 読み方（1 行だけ返る。起動が 0 件でも 1 行）:
--   fires        実装の起動の数（セッションを起動できた /fire の数。同じ回で 2 回起動したら 2）
--   empty_fires  空振りの数。回ごとに「起動の数 − 取れた回なら 1」の合計（2 回起動して 1 つが取れたら 1 つが空振り）
--   empty_ratio  empty_fires / fires（0 から 1。fires が 0 のときは NULL）
--
-- 前提:
--   1. 起動と着手を、Issue と回の番号で 1 対 1 に結ぶ（時刻の幅では当てない）。
--   2. 影の間は /fire を呼ばないので、起動は 0 件で、割合は NULL。影の間に「頼むはずだった」起動は
--      director_actions の fire にあるが、着手が起きないので、この割合には入れない。
--   3. /fire の後、結果を指揮に渡す前に受け手が落ちると、その起動は残らない（fires が少なめに出る）。
--      その跡は double-launch.sql の turned_away で見る。
--   4. rereview の起動は数えない（外の番の起こし直しで、回を取らないこともある仕事のため）。
WITH launches AS (
  SELECT issue, run, COUNT(*) AS fires
  FROM routine_fire_attempts
  WHERE result = 'fired' AND job = 'implement'
  GROUP BY issue, run
),
judged AS (
  SELECT
    l.fires AS fires,
    EXISTS (
      SELECT 1
      FROM routine_claims c
      WHERE c.issue = l.issue AND c.run = l.run AND c.claimed = 1 AND c.job = 'implement'
    ) AS claimed
  FROM launches l
)
SELECT
  COALESCE(SUM(fires), 0) AS fires,
  COALESCE(SUM(fires - claimed), 0) AS empty_fires,
  CASE
    WHEN COALESCE(SUM(fires), 0) = 0 THEN NULL
    ELSE SUM(fires - claimed) * 1.0 / SUM(fires)
  END AS empty_ratio
FROM judged
