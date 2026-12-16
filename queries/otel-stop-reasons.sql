-- OTel の記録から、止まった理由の種類（セッションと Issue ごと）
--
-- 何が分かるか:
--   Claude Code の OpenTelemetry のイベント（otel_events）のうち、作業が止まる・進まない理由になる 4 つの種類を、
--   Issue・回・セッションごとに数える。
--
-- 読み方（列は issue・run・session・reason・detail・n・first_at・last_at・meaning）:
--   reason:
--     tool-failed = 道具の失敗（claude_code.tool_result で success が false）。detail は「道具の名前 / 失敗の種類（error_type）」
--     denied     = 断られた操作（claude_code.tool_decision で decision が 'reject'）。detail は「道具の名前 / 出どころ（source）」
--     api-error  = API の失敗（claude_code.api_error）。detail は状態の番号（status_code。無ければ '-'）
--     refusal    = 拒否（claude_code.api_refusal）。detail はモデルの名前（無ければ '-'）
--   session は ccr.session.id（クラウドのセッション）があればそれ、無ければ session.id。
--   issue・run は resource の factory.issue・factory.round（列 run）。届かなかった記録は NULL の行になる。
--   n は件数、first_at・last_at は記録の時刻（UNIX 時刻のミリ秒）の最初と最後。件数のある組だけが行になる。
--   並びは Issue・回・セッションの順（NULL が先）、同じ中では件数の多い順。
--
-- 前提:
--   1. 試し（クラウドのセッション）では、権限で止まった操作は tool_decision に出なかった。主に見るのは tool-failed と api-error で、
--      denied は届いたときだけ行になる。
--   2. decision の値は、文書（monitoring-usage）の 'accept'・'reject' による。ほかの値は数えない。
--   3. tool_result の decision_type（同じ判定の写し）は数えない（tool_decision と 2 重に数えないため）。
--   4. 同じ記録は受け口で 1 行にまとめてあるので、送り直しで件数は増えない。
SELECT
  repository,
  issue,
  run,
  session,
  reason,
  detail,
  COUNT(*) AS n,
  MIN(at) AS first_at,
  MAX(at) AS last_at,
  CASE reason
    WHEN 'tool-failed' THEN '道具の失敗'
    WHEN 'denied' THEN '断られた操作'
    WHEN 'api-error' THEN 'API の失敗'
    WHEN 'refusal' THEN '拒否'
  END AS meaning
FROM (
  SELECT
    repository,
    issue,
    run,
    COALESCE(ccr_session_id, session_id) AS session,
    CASE name
      WHEN 'claude_code.tool_result' THEN 'tool-failed'
      WHEN 'claude_code.tool_decision' THEN 'denied'
      WHEN 'claude_code.api_error' THEN 'api-error'
      WHEN 'claude_code.api_refusal' THEN 'refusal'
    END AS reason,
    CASE name
      WHEN 'claude_code.tool_result'
        THEN COALESCE(tool_name, '-') || ' / ' || COALESCE(error_type, '-')
      WHEN 'claude_code.tool_decision'
        THEN COALESCE(tool_name, '-') || ' / ' || COALESCE(decision_source, '-')
      WHEN 'claude_code.api_error' THEN COALESCE(CAST(status_code AS TEXT), '-')
      ELSE COALESCE(model, '-')
    END AS detail,
    at
  FROM otel_events
  WHERE (name = 'claude_code.tool_result' AND success = 0)
     OR (name = 'claude_code.tool_decision' AND decision = 'reject')
     OR name IN ('claude_code.api_error', 'claude_code.api_refusal')
)
GROUP BY repository, issue, run, session, reason, detail
ORDER BY repository, issue, run, session, n DESC, reason, detail
