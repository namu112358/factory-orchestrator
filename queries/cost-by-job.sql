-- OTel の記録から、仕事（job）ごとの費用とトークン、どの回にも結べなかったセッションの「その他」
--
-- 何が分かるか:
--   ビュー run_costs（1 行 = 回）を仕事ごとに足し合わせた行と、どの回にも結べなかった otel_events の記録を足した「その他」の行を、
--   UNION ALL で並べる（Issue #187。#52 の続き）。Issue・回ごとの費用は run_costs と queries/otel-cost-by-issue.sql で出す。
--
-- 読み方（列は bucket・repository・job・runs・sessions・api_requests・input_tokens・output_tokens・cache_read_tokens・
--         cache_creation_tokens・cost_usd）:
--   bucket は行の種類。job: 仕事ごとの行・other: 「その他」の行。
--   job は仕事（refine・implement・fix・rereview など）。job が NULL の回は 1 つの行にまとめる。「その他」の行は NULL。
--   runs は回の数（「その他」は 0）。sessions はセッションの数（仕事ごとの行は回ごとの数の合計。「その他」は session_id の数で、
--   session_id が NULL の記録は数えない）。api_requests は claude_code.api_request の数。
--   トークンは種類ごとの合計、cost_usd は費用（米ドル）の合計（値の無い記録は 0 として足す）。
--   並びは bucket（job が先）・リポジトリ・仕事の順（NULL が先）。「その他」の行はリポジトリごとに 1 行で、記録が無ければ出ない。
--
-- 前提:
--   1. 「その他」は、run_costs の run_sessions と同じ条件（sessions の issue・run が両方ある、または routine_claims の
--      claimed = 1 の session_id で結べる）のどれにも入らないセッションの記録。session_id が NULL の記録も入れる。
--      issue が分かっていて run が分からない（かつ /claim で結べない）セッションも、別の行を作らずここに入れる。
--      結べても回の行（runs）が無いセッションは run_costs のどの行にも出ないので、これも「その他」に入れる（合計を元の表とそろえる）。
--   2. cost_usd は Claude Code が見積もった値で、請求の額とは違うことがある。メトリクス（claude_code.cost.usage）は使わない。
--   3. 1 つのセッションが 2 つ以上の回を取ったときは、run_costs が両方の回に足すので、全行の合計が otel_events の合計より大きくなる。
--      各セッションが 1 つの回だけを取るなら、全行の cost_usd の合計は SELECT SUM(cost_usd) FROM otel_events と合う（丸めの差を除く）。
WITH
linked AS (
  SELECT repository, issue, run, session_id FROM sessions WHERE issue IS NOT NULL AND run IS NOT NULL
  UNION
  SELECT c.repository, c.issue, c.run, c.session_id
  FROM routine_claims AS c
  JOIN sessions AS s ON s.session_id = c.session_id
  WHERE c.claimed = 1 AND (s.issue IS NULL OR s.run IS NULL)
),
counted AS (
  SELECT DISTINCT l.session_id
  FROM linked AS l
  JOIN runs AS r ON r.repository = l.repository AND r.issue = l.issue AND r.run = l.run
)
SELECT
  'job' AS bucket,
  repository,
  job,
  COUNT(*) AS runs,
  SUM(sessions) AS sessions,
  SUM(api_requests) AS api_requests,
  SUM(input_tokens) AS input_tokens,
  SUM(output_tokens) AS output_tokens,
  SUM(cache_read_tokens) AS cache_read_tokens,
  SUM(cache_creation_tokens) AS cache_creation_tokens,
  ROUND(SUM(cost_usd), 6) AS cost_usd
FROM run_costs
GROUP BY repository, job
UNION ALL
SELECT
  'other' AS bucket,
  e.repository,
  NULL AS job,
  0 AS runs,
  COUNT(DISTINCT e.session_id) AS sessions,
  SUM(CASE WHEN e.name = 'claude_code.api_request' THEN 1 ELSE 0 END) AS api_requests,
  SUM(COALESCE(e.input_tokens, 0)) AS input_tokens,
  SUM(COALESCE(e.output_tokens, 0)) AS output_tokens,
  SUM(COALESCE(e.cache_read_tokens, 0)) AS cache_read_tokens,
  SUM(COALESCE(e.cache_creation_tokens, 0)) AS cache_creation_tokens,
  ROUND(SUM(COALESCE(e.cost_usd, 0)), 6) AS cost_usd
FROM otel_events AS e
WHERE e.session_id IS NULL
   OR NOT EXISTS (SELECT 1 FROM counted AS k WHERE k.session_id = e.session_id)
GROUP BY e.repository
ORDER BY bucket, repository, job
