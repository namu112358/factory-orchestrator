-- OTel のスパンを、Issue と回ごとに集める
--
-- 何が分かるか:
--   トレースのスパン（otel_spans）を、/claim で回を取れたセッション（routine_claims の claimed = 1）に結び、
--   Issue・回・スパンの名前ごとに、数・かかった時間・トークン・失敗を足し合わせる。
--
-- 読み方（列は issue・run・name・spans・traces・duration_ms・max_duration_ms・input_tokens・output_tokens・
--         cache_read_tokens・cache_creation_tokens・errors・first_at・last_at）:
--   issue・run は /claim で取った Issue と回（routine_claims の issue・run）。
--   name はスパンの名前（claude_code.interaction・claude_code.llm_request・claude_code.tool など）。
--   spans はスパンの数。traces はトレースの数（trace_id の重ならない数）。
--   duration_ms はかかった時間（ミリ秒）の合計、max_duration_ms はいちばん長いもの。親のスパンは子を含むので、名前をまたいで足さない。
--   トークンは種類ごとの合計（値の無いスパンは 0 として足す）。
--   errors は、状態が error か、属性の success が false のスパンの数。
--   first_at・last_at はスパンの始まりの時刻（UNIX 時刻のミリ秒）の最初と最後。
--   並びは Issue・回・名前の順。
--
-- 前提:
--   1. スパンの session_id（Claude Code の session.id）と routine_claims.session_id を結ぶ。/claim で session_id を名乗らなかった回・
--      session.id の無いスパンは出てこない（resource の factory.issue・factory.round は、Routine では起動ごとに付けられないので使わない）。
--   2. 同じセッションが同じ回を 2 度取った行があっても、足し過ぎないよう、Issue・回・セッションを 1 つにまとめてから結ぶ。
--   3. 同じスパンは受け口で 1 行にまとめてあるので、送り直しで足し過ぎない。
SELECT
  c.repository,
  c.issue,
  c.run,
  s.name,
  COUNT(*) AS spans,
  COUNT(DISTINCT s.trace_id) AS traces,
  ROUND(COALESCE(SUM(s.duration_ms), 0), 3) AS duration_ms,
  ROUND(COALESCE(MAX(s.duration_ms), 0), 3) AS max_duration_ms,
  COALESCE(SUM(s.input_tokens), 0) AS input_tokens,
  COALESCE(SUM(s.output_tokens), 0) AS output_tokens,
  COALESCE(SUM(s.cache_read_tokens), 0) AS cache_read_tokens,
  COALESCE(SUM(s.cache_creation_tokens), 0) AS cache_creation_tokens,
  SUM(CASE WHEN s.status = 'error' OR s.success = 0 THEN 1 ELSE 0 END) AS errors,
  MIN(s.start_at) AS first_at,
  MAX(s.start_at) AS last_at
FROM otel_spans s
JOIN (
  SELECT DISTINCT repository, issue, run, session_id
  FROM routine_claims
  WHERE claimed = 1 AND session_id IS NOT NULL
) c ON c.session_id = s.session_id
GROUP BY c.repository, c.issue, c.run, s.name
ORDER BY c.repository, c.issue, c.run, s.name
