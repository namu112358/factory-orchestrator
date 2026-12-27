-- sessions を otel_events から作り直す（Issue #96。1 行 = セッション（OTel の session.id））
--
-- 何が分かるか:
--   受け口が書いた sessions と同じ形の行。`INSERT OR REPLACE INTO sessions SELECT * FROM (この問い合わせ)` の形で使う。
--   repository（Issue #135）は、そのセッションの記録の行のリポジトリ（いちばん後の記録のもの。決め方は docs/design/repositories.md）。
--   受け口（src/telemetry/otlp.ts の sessionStatement）は、同じ決め方を、記録の届いたセッションだけに絞って流し、行を書き直す。
--   migrations/0019_runs.sql も、同じ決め方で、今ある記録から sessions を埋める。
--
-- 前提:
--   1. 読むのは session_id のある記録だけ。first_at・last_at は、そのセッションの記録の時刻のいちばん前と後。
--   2. issue・run は、Issue の分かる（resource の factory.issue がある）記録のうち、時刻がいちばん後のもの（同じなら id の大きいもの）の
--      factory.issue・factory.round。無ければ NULL（Routine では起動ごとに付けられないので、たいてい NULL。回に結ぶのは
--      ビューの run_costs が /claim で名乗ったセッションの ID で補う）。ccr_session_id も、値のある記録のうち、いちばん後のもの。
--   3. model は、API の呼び出し（claude_code.api_request）のうち、いちばん多く使われたモデル（同じ数なら名前の順で先のもの）。
--      呼び出しの記録が無ければ NULL。
--   4. 時刻は UNIX 時刻のミリ秒。
SELECT
  e.session_id,
  (SELECT x.issue FROM otel_events AS x
   WHERE x.session_id = e.session_id AND x.issue IS NOT NULL
   ORDER BY x.at DESC, x.id DESC LIMIT 1) AS issue,
  (SELECT x.run FROM otel_events AS x
   WHERE x.session_id = e.session_id AND x.issue IS NOT NULL
   ORDER BY x.at DESC, x.id DESC LIMIT 1) AS run,
  (SELECT x.ccr_session_id FROM otel_events AS x
   WHERE x.session_id = e.session_id AND x.ccr_session_id IS NOT NULL
   ORDER BY x.at DESC, x.id DESC LIMIT 1) AS ccr_session_id,
  (SELECT x.model FROM otel_events AS x
   WHERE x.session_id = e.session_id AND x.name = 'claude_code.api_request' AND x.model IS NOT NULL
   GROUP BY x.model ORDER BY COUNT(*) DESC, x.model LIMIT 1) AS model,
  MIN(e.at) AS first_at,
  MAX(e.at) AS last_at,
  (SELECT x.repository FROM otel_events AS x
   WHERE x.session_id = e.session_id
   ORDER BY x.at DESC, x.id DESC LIMIT 1) AS repository
FROM otel_events AS e
WHERE e.session_id IS NOT NULL
GROUP BY e.session_id
ORDER BY e.session_id
