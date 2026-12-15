-- 二重の着手の数（同じ Issue の同じ回で、起動が 2 回以上記録されたもの）
--
-- 何が分かるか:
--   director_actions の fire（Routine の起動を頼む）が、同じ Issue・同じ回（run）で 2 回以上あった組の数。
--   合格の線は 0 件。
--
-- 読み方（1 行だけ返る。記録が 0 件でも 1 行で、どれも 0）:
--   double_runs  2 回以上起動が記録された（Issue, 回）の組の数
--   extra_fires  余分な起動の数（各組の起動の数 − 1 の合計）
--   issues       その組がある Issue の数
--   どの Issue・どの回かを見るときは、下の最後の SELECT を `SELECT issue, run, fires FROM dup` に替えて流す。
--
-- 前提:
--   1. 今は指揮が影なので、fire は「起動を頼むはずだった」記録（shadow = 1）で、実際に Routine は起動していない。
--      この数字は、指揮が同じ回を 2 度出していないかを見るもので、Routine が 2 つ実際に着手した数ではない。
--      実際の二重の着手（2 つのセッションが同じ回を取った）は、claim（回を取る）を回ごとに残す列か表が無いと数えられない。
--   2. 仕事（job）は分けない。出し直し（implement）も起こし直し（rereview）も同じ数え方。
--   3. 指揮は id で重複を捨てて書くので、D1 に書き直しただけでは増えない。
WITH dup AS (
  SELECT issue, run, COUNT(*) AS fires
  FROM director_actions
  WHERE type = 'fire'
  GROUP BY issue, run
  HAVING COUNT(*) >= 2
)
SELECT
  COUNT(*) AS double_runs,
  COALESCE(SUM(fires - 1), 0) AS extra_fires,
  COUNT(DISTINCT issue) AS issues
FROM dup
