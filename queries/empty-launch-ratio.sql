-- 空振りの起動の割合（起動の記録のうち、その回で着手（claim）が起きなかったものの割合）
--
-- 何が分かるか:
--   実装の起動（director_actions の fire で job = 'implement'）のうち、その後に claim が起きなかったものの割合。
--   合格の線は 5% 以下。
--
-- 読み方（1 行だけ返る。起動が 0 件でも 1 行）:
--   fires        実装の起動の記録の数
--   empty_fires  その回の間に claim の記録が無かった起動の数
--   empty_ratio  empty_fires / fires（0 から 1。fires が 0 のときは NULL）
--
-- 前提（今の表では、近い数字しか出せない）:
--   1. claim の記録が、回の番号付きでは表に無い。claim を受けた指揮は、ラベルを写す「すること」だけを
--      director_actions に書く（type = 'label'・reason = 'claim'。run 列は label では NULL）。
--      そこで、ある起動の「その回の間」を、起動の時刻から、同じ Issue の次の起動の時刻まで
--      （次が無ければ最後まで）とみなし、その間に同じ Issue の claim のラベルがあれば着手あり、とする。
--   2. 足りない列: claim の記録に回の番号（run）を持つ列（例: director_actions の label 行の run、または claim 専用の表）。
--      あれば、時刻の幅で当てずに、回の番号で 1 対 1 に結べる。
--   3. 今は影（shadow = 1）で、起動は「頼むはずだった」記録。実際に Routine は起動しないので、
--      claim も起きず、割合は 1 に近くなる。割合が意味を持つのは、影を外して起動と claim の両方が流れてから。
--   4. rereview の起動は、回を取らない仕事なので数えない。
WITH fires AS (
  SELECT
    issue,
    at,
    LEAD(at) OVER (PARTITION BY issue ORDER BY at, rowid) AS next_fire_at
  FROM director_actions
  WHERE type = 'fire' AND job = 'implement'
),
judged AS (
  SELECT
    EXISTS (
      SELECT 1
      FROM director_actions c
      WHERE c.issue = f.issue
        AND c.type = 'label'
        AND c.reason = 'claim'
        AND c.at >= f.at
        AND (f.next_fire_at IS NULL OR c.at < f.next_fire_at)
    ) AS claimed
  FROM fires f
)
SELECT
  COUNT(*) AS fires,
  COALESCE(SUM(1 - claimed), 0) AS empty_fires,
  CASE WHEN COUNT(*) = 0 THEN NULL ELSE SUM(1 - claimed) * 1.0 / COUNT(*) END AS empty_ratio
FROM judged
