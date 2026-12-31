-- 自己レビューとレビュー役の指摘を、どちらの返事かを伏せて並べる（両方が差し戻した組だけ。1 行 = 1 組）
--
-- 何が分かるか:
--   判定する AI に渡す文。同じ原因の指摘かを判定させる（docs/runbooks/self-review-compare.md）。
--
-- 読み方:
--   pair   組の番号（レビュー役の記録の rowid。後から記録が増えても変わらない）
--   a・b   止める指摘の行だけ。どちらがレビュー役かは、commit の 7 文字めの偶奇で入れ替える
--
-- 前提:
--   1. 組の決め方と指摘の行の読み方は、queries/self-review-pairs.sql と同じ（変えるときは両方を直す）。
--   2. 指摘の行が読めない返事のある組は入らない（数は self-review-pairs.sql の unreadable）。
--   3. a と b の対応は、判定が終わってから、最後の SELECT の「a, b」を「side, size_only, reviewer_is」に替えて引く。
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
  SELECT r.id, r.head, IIF(r.before IS NULL, 'first', 'recheck') AS side,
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
  SELECT s.id, s.who, j.key AS n, j.value AS text, substr(j.value, instr(j.value, ' — ') + 3) AS rest
  FROM stop AS s, json_each('[' || replace(json_quote(replace(
    substr(s.output, 1, instr(s.output || char(10) || '止めない指摘:', char(10) || '止めない指摘:') - 1),
    char(10), char(57344))), char(57344), '","') || ']') AS j
  WHERE j.value GLOB '- *'
),
found AS MATERIALIZED (
  SELECT id, who, group_concat(text, char(10) ORDER BY n) AS findings,
    MIN(instr(substr(rest, 1, MAX(instr(rest, ' — ') - 1, 0)), '400 行') > 0) AS size_only
  FROM line GROUP BY id, who
),
keyed AS (
  SELECT id, side, IIF(instr('02468ace', substr(head, 7, 1)) > 0, 'a', 'b') AS reviewer_is FROM pair
),
blinded AS (
  SELECT k.id AS pair, k.side, r.size_only, k.reviewer_is,
    IIF(k.reviewer_is = 'a', r.findings, s.findings) AS a,
    IIF(k.reviewer_is = 'a', s.findings, r.findings) AS b
  FROM keyed AS k
  JOIN found AS r ON r.id = k.id AND r.who = 'reviewer'
  JOIN found AS s ON s.id = k.id AND s.who = 'self'
)
SELECT pair, a, b FROM blinded ORDER BY pair
