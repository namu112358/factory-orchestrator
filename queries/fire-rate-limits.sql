-- 起動の上限（429）で待った回数と長さ（日ごと・口ごと。Issue #201）
--
-- 何が分かるか:
--   日ごと（UTC）・起動の口ごとに、/fire が上限（429）を返した回数と、その答えが示した待つ長さ（Retry-After）の合計。
--   1 時間ごとの呼んだ数と残りの回数は queries/fire-rate-limit.sql（Issue #186）で見る。
--
-- 読み方（429 を受けた日と口だけ、新しい日から、日の中は口の名前の順に 1 行ずつ）:
--   day            日（UTC。'YYYY-MM-DD'）
--   port           口の名前（default・default#2・login:<ログイン名>/refine#2 など。src/dispatch/core/ports.ts。
--                  GET /state の ports[].port と同じ）。口を知らない古い行は NULL のまとまり
--   rate_limited   429 を受けた回数（retry_after_seconds が NULL の行も数える）
--   wait_seconds   retry_after_seconds の合計（NULL の行は外す。全部 NULL なら NULL）。上限の答えが示した待つ長さの合計で、
--                  実際に待った長さの目安（別の口がすぐ空いて待たなかった分・ほかの依頼と重なった分も、そのまま足す）
--
-- 前提:
--   1. 日は called_at（/fire を呼んだ時刻。UNIX 時刻のミリ秒）を UTC の日に丸めて決める。
--   2. 数えるのは result = 'rate-limited' の行だけ（呼ぶ前に書いた結果の分からない行・起動できた行は数えない）。
--   3. port は migrations/0022 で足した列。口を知る前の受け手が書いた行は NULL。
WITH
-- 1 つのリポジトリだけを見るときは、scope の '*' を 'owner/name' に替える（'*' は全部。Issue #135。docs/design/repositories.md）
scope(pattern) AS (VALUES ('*'))
SELECT
  strftime('%Y-%m-%d', called_at / 1000, 'unixepoch') AS day,
  port,
  COUNT(*) AS rate_limited,
  SUM(retry_after_seconds) AS wait_seconds
FROM routine_fire_attempts
WHERE result = 'rate-limited'
  AND repository GLOB (SELECT pattern FROM scope)
GROUP BY day, port
ORDER BY day DESC, port IS NULL, port
