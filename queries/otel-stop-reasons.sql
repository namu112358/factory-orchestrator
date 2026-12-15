-- OTel の記録から、止まった理由の種類（セッションと Issue ごと）
--
-- 何が分かるか:
--   Claude Code の OpenTelemetry のイベント（otel_events）のうち、作業が止まる・進まない理由になる 3 つの種類を、
--   Issue・回・セッションごとに数える。
--
-- 読み方（列は issue・round・session・reason・detail・n・first_at・last_at・meaning）:
--   reason:
--     denied     = 断られた操作（claude_code.tool_decision で decision が 'reject'）。detail は「道具の名前 / 出どころ（source）」
--     api-error  = API の失敗（claude_code.api_error）。detail は状態の番号（status_code。無ければ '-'）
--     refusal    = 拒否（claude_code.api_refusal）。detail はモデルの名前（無ければ '-'）
--   session は ccr.session.id（クラウドのセッション）があればそれ、無ければ session.id。
--   issue・round は resource の factory.issue・factory.round。届かなかった記録は NULL の行になる。
--   n は件数、first_at・last_at は記録の時刻（UNIX 時刻のミリ秒）の最初と最後。件数のある組だけが行になる。
--   並びは Issue・回・セッションの順（NULL が先）、同じ中では件数の多い順。
--
-- 前提:
--   1. decision の値は、文書（monitoring-usage）の 'accept'・'reject' による。ほかの値は数えない。
--   2. tool_result の decision_type（同じ判定の写し）は数えない（tool_decision と 2 重に数えないため）。
--   3. 同じ記録は受け口で 1 行にまとめてあるので、送り直しで件数は増えない。
SELECT
  issue,
  round,
  session,
  reason,
  detail,
  COUNT(*) AS n,
  MIN(at) AS first_at,
  MAX(at) AS last_at,
  CASE reason
    WHEN 'denied' THEN '断られた操作'
    WHEN 'api-error' THEN 'API の失敗'
    WHEN 'refusal' THEN '拒否'
  END AS meaning
FROM (
  SELECT
    issue,
    round,
    COALESCE(ccr_session_id, session_id) AS session,
    CASE name
      WHEN 'claude_code.tool_decision' THEN 'denied'
      WHEN 'claude_code.api_error' THEN 'api-error'
      WHEN 'claude_code.api_refusal' THEN 'refusal'
    END AS reason,
    CASE name
      WHEN 'claude_code.tool_decision'
        THEN COALESCE(tool_name, '-') || ' / ' || COALESCE(decision_source, '-')
      WHEN 'claude_code.api_error' THEN COALESCE(CAST(status_code AS TEXT), '-')
      ELSE COALESCE(model, '-')
    END AS detail,
    at
  FROM otel_events
  WHERE (name = 'claude_code.tool_decision' AND decision = 'reject')
     OR name IN ('claude_code.api_error', 'claude_code.api_refusal')
)
GROUP BY issue, round, session, reason, detail
ORDER BY issue, round, session, n DESC, reason, detail
