-- OTel の記録から、Issue と回ごとの費用とトークン
--
-- 何が分かるか:
--   claude_code.api_request のイベント（30 日たった分は合計。ビュー otel_costs）を、Issue と回ごとに足し合わせる。
--
-- 読み方（列は issue・run・sessions・requests・cost_usd・input_tokens・output_tokens・cache_read_tokens・cache_creation_tokens・first_at・last_at）:
--   issue・run は resource の factory.issue・factory.round（列 run）。届かなかった記録は NULL の行にまとめる。
--   sessions はセッションの数（ccr.session.id、無ければ session.id）。requests は API を呼んだ回数。
--   cost_usd は費用（米ドル）の合計。トークンは種類ごとの合計（値の無い記録は 0 として足す）。
--   first_at・last_at は記録の時刻（UNIX 時刻のミリ秒）の最初と最後。
--   並びは Issue・回の順（NULL が先）。
--
-- 前提:
--   1. 費用はイベントの cost_usd を足す。メトリクス（claude_code.cost.usage）は累積か差分かが送り手の設定で変わるので使わない。
--   2. cost_usd は Claude Code が見積もった値で、請求の額とは限らない。
--   3. 同じ記録は受け口で 1 行にまとめてあるので、送り直しで足し過ぎない。
SELECT
  repository,
  issue,
  run,
  COUNT(DISTINCT COALESCE(ccr_session_id, session_id)) AS sessions,
  SUM(events) AS requests,
  ROUND(COALESCE(SUM(cost_usd), 0), 6) AS cost_usd,
  COALESCE(SUM(input_tokens), 0) AS input_tokens,
  COALESCE(SUM(output_tokens), 0) AS output_tokens,
  COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
  COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
  MIN(first_at) AS first_at,
  MAX(last_at) AS last_at
FROM otel_costs
WHERE name = 'claude_code.api_request'
GROUP BY repository, issue, run
ORDER BY repository, issue, run
