-- OpenTelemetry のイベント（otel_events）を、日（UTC）と名前ごとに数える（Issue #271。docs/design/d1-writes.md）
--
-- 何が分かるか:
--   どの種類のイベントが otel_events の行を使っているか。D1 の 1 日の書き込みを減らすときに、書かない種類を選ぶのに使う
--   （今は、断っていない許可の判定（claude_code.tool_decision）を書かない。src/d1/core/d1-writes.ts の keepOtelEvent）。
--
-- 読み方（1 行 = 日と名前。day の新しい順、同じ日は rows の多い順）:
--   day         日（UTC。'YYYY-MM-DD'。受けた時刻 received_at で決める）
--   name        イベントの名前
--   rows        行の数
--   sessions    その名前の行がある session_id の数（session_id の無い行は数えない）
--   rejects     decision が 'reject' の行の数（tool_decision で書いているのは、これだけ）
--
-- 前提:
--   1. この 7 日の行だけ。表を全部読む。
--   2. 書かなくした種類は、書かなくした日から行が無くなる（減った分は、前の日と比べて見る）。
SELECT
  date(received_at / 1000, 'unixepoch') AS day,
  name,
  COUNT(*) AS rows,
  COUNT(DISTINCT session_id) AS sessions,
  SUM(CASE WHEN decision = 'reject' THEN 1 ELSE 0 END) AS rejects
FROM otel_events
WHERE received_at >= (CAST(strftime('%s', 'now') AS INTEGER) / 86400 - 6) * 86400000
GROUP BY day, name
ORDER BY day DESC, rows DESC, name;
