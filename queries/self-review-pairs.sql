-- 自己レビューとレビュー役の結果を、同じ commit の組にして数える（1 行 = リポジトリと側）
--
-- 何が分かるか:
--   レビュー役の差し戻しのうち、自己レビューも差し戻していた割合。同じ指摘だったかは分からない（docs/runbooks/self-review-compare.md）。
--
-- 読み方（数は、すべて組の数）:
--   side              first: PR の最初の 1 回・recheck: 一度合格した後の見せ直し
--   pairs             組
--   reviewer_stops    レビュー役の差し戻し（size_stops + other_stops）
--   both_stops        そのうち、自己レビューも差し戻したもの（size_both + other_both）
--   size_stops・size_both    レビュー役の止める指摘が、行数（400 行を超える）だけのもの
--   other_stops・other_both  それ以外
--   self_only_stops   自己レビューだけが差し戻したもの
--   unreadable        差し戻しなのに、指摘の行が 1 つも読めない返事を含むもの（ほかの列にも入る。レビュー役の分は other_stops）
--
-- 前提:
--   1. 組は、PR・clone・commit が同じで、自己レビューがレビュー役より先のもの。同じ commit をレビュー役に 2 回見せたら、最初の 1 回だけを使う。
--   2. 側は、その PR のレビュー役の直前の結果で決める。clone をまたぎ、組にならなかった回も見る。直前が差し戻しなら、数えない。
--   3. 指摘の行は、「止めない指摘:」の行より前の、「- 」で始まる行。行数だけかは、「 — 」で区切った 2 つめ（当たる基準）だけで見る。
--   4. 同じブランチで PR を作り直すと、前の PR の記録が新しい PR にも載るので、新しい PR の行だけを使う。
WITH
review AS MATERIALIZED (
  SELECT MAX(pr) AS pr, rowid AS id, repository, clone, name, verdict, head, output, at
  FROM local_findings
  WHERE kind = 'review' AND name IN ('prereview', 'self-review')
  GROUP BY repository, clone, at, name
),
reviewer AS (
  SELECT *,
    LAG(verdict) OVER (PARTITION BY repository, pr ORDER BY at, id) AS before,
    ROW_NUMBER() OVER (PARTITION BY repository, pr, clone, head ORDER BY at, id) AS n
  FROM review WHERE name = 'prereview'
),
pair AS MATERIALIZED (
  SELECT r.id, r.repository, IIF(r.before IS NULL, 'first', 'recheck') AS side,
    r.verdict AS reviewer, r.output AS reviewer_output, s.verdict AS self, s.output AS self_output
  FROM reviewer AS r
  JOIN review AS s ON s.name = 'self-review' AND s.repository = r.repository AND s.pr = r.pr
    AND s.clone = r.clone AND s.head = r.head AND s.at < r.at
  WHERE r.n = 1 AND r.before IS NOT 'stop'
),
stop AS (
  SELECT id, 'reviewer' AS who, reviewer_output AS output FROM pair WHERE reviewer = 'stop'
  UNION ALL
  SELECT id, 'self', self_output FROM pair WHERE self = 'stop'
),
-- 本文にある \n の文字を改行と取り違えないよう、改行を、本文に出ない私用領域の文字に替えてから JSON の配列にする
line AS (
  SELECT s.id, s.who, j.value AS text, substr(j.value, instr(j.value, ' — ') + 3) AS rest
  FROM stop AS s, json_each('[' || replace(json_quote(replace(
    substr(s.output, 1, instr(s.output || char(10) || '止めない指摘:', char(10) || '止めない指摘:') - 1),
    char(10), char(57344))), char(57344), '","') || ']') AS j
  WHERE j.value GLOB '- *'
),
found AS MATERIALIZED (
  SELECT id, who, MIN(instr(substr(rest, 1, MAX(instr(rest, ' — ') - 1, 0)), '400 行') > 0) AS size_only
  FROM line GROUP BY id, who
),
judged AS (
  SELECT p.repository, p.side, p.reviewer = 'stop' AS stopped, p.self = 'stop' AS self_stopped,
    COALESCE(r.size_only, 0) AS size_only,
    (p.reviewer = 'stop' AND r.id IS NULL) OR (p.self = 'stop' AND s.id IS NULL) AS unreadable
  FROM pair AS p
  LEFT JOIN found AS r ON r.id = p.id AND r.who = 'reviewer'
  LEFT JOIN found AS s ON s.id = p.id AND s.who = 'self'
)
SELECT repository, side,
  COUNT(*) AS pairs,
  SUM(stopped) AS reviewer_stops,
  SUM(stopped AND self_stopped) AS both_stops,
  SUM(stopped AND size_only) AS size_stops,
  SUM(stopped AND size_only AND self_stopped) AS size_both,
  SUM(stopped AND NOT size_only) AS other_stops,
  SUM(stopped AND NOT size_only AND self_stopped) AS other_both,
  SUM(self_stopped AND NOT stopped) AS self_only_stops,
  SUM(unreadable) AS unreadable
FROM judged
GROUP BY repository, side
ORDER BY repository, side
