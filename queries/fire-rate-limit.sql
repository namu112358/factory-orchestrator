-- 起動の API（/fire）の上限の余裕（1 時間ごと。Issue #186）
--
-- 何が分かるか:
--   1 時間ごと（UTC）に、/fire を呼んだ数と、そのうち起動できた数・上限（429）で断られた数、
--   答えのヘッダーから読んだ残りの回数のいちばん小さい値。残りが 0 に近い時間帯は、上限に余裕が無かった。
--
-- 読み方（/fire を呼んだ試みがある時間帯だけ、新しい時間帯から 1 行ずつ）:
--   hour          時間帯の始まり（UTC。'YYYY-MM-DD HH:00'）
--   calls         /fire を呼んだ数（やり直しも 1 回ずつ。通信の失敗も数える）
--   fired         そのうち起動できた数（result = 'fired'）
--   rate_limited  そのうち上限（429）で断られた数（result = 'rate-limited'）
--   min_remaining rate_limit_remaining のいちばん小さい値（その時間帯に残りを読めた答えが無ければ NULL）
--
-- 前提:
--   1. 時間帯は called_at（/fire を呼んだ時刻。UNIX 時刻のミリ秒）を UTC の時間に丸めて決める。
--   2. 「呼んだ」は result が fired・rate-limited・error か、http_status のある fatal（やり直しても無駄な応答）。
--      呼ばずに決めた試み（設定の欠け・口が無い fatal・影の dropped-shadow）と、結果の分からない NULL は数えない。
--   3. ヘッダーの名前は実物で確かめていない。rate_limit_headers を見て、名前が違えば数の列の読み方
--      （src/dispatch/core/dispatch.ts の fireRateLimit）を直す。rate_limit_remaining は、上限の種類（どの時間の幅の上限か）を問わず、
--      決めた名前の順で最初に読めた値。
--   4. migrations/0027_fire_rate_limit.sql を当てる前の行は、min_remaining に入らない（列が NULL）。
WITH
-- 1 つのリポジトリだけを見るときは、scope の '*' を 'owner/name' に替える（'*' は全部。Issue #135。docs/design/repositories.md）
scope(pattern) AS (VALUES ('*')),
calls AS (
  SELECT
    strftime('%Y-%m-%d %H:00', called_at / 1000, 'unixepoch') AS hour,
    result,
    rate_limit_remaining
  FROM routine_fire_attempts
  WHERE (result IN ('fired', 'rate-limited', 'error') OR (result = 'fatal' AND http_status IS NOT NULL))
    AND repository GLOB (SELECT pattern FROM scope)
)
SELECT
  hour,
  COUNT(*) AS calls,
  SUM(result = 'fired') AS fired,
  SUM(result = 'rate-limited') AS rate_limited,
  MIN(rate_limit_remaining) AS min_remaining
FROM calls
GROUP BY hour
ORDER BY hour DESC
