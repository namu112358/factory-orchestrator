-- 断ったリクエストの内訳（rejected_requests。migrations/0007_rejections.sql・0009_rejections_traces.sql・0013_rejections_owner.sql）
--
-- 何が分かるか:
--   受け口が断ったリクエスト（4xx）の回数を、口・状態・理由・鍵の来方ごとに。
--   例: /claim の 401 が bad-key で key_kind が bearer なら、専用のヘッダ（X-Factory-Claim-Key）でなく
--   Authorization で別の鍵（プロキシが差し込んだ OTLP の鍵など）が届いている。
--   /otlp/v1/logs の 415 が bad-type なら protobuf で、bad-encoding なら圧縮して送られている。
--   401 が not-configured なら、受け口の側に秘密の値が置かれていない。
--
-- 読み方（列は port・status・reason・key_kind・n・minutes・first_at・last_at）:
--   port      口（github・signal・claim・done・owner・state・otlp-logs・otlp-metrics・otlp-traces。知らないパスは other）
--   status    返した状態（400・401・404・405・409・413・415）
--   reason    理由の短い語（src/ingest/core/rejection.ts の RejectReason）
--   key_kind  鍵の来方（header: 口の専用のヘッダ・bearer: Authorization: Bearer・authorization-other: Bearer 以外の
--             Authorization・signature: GitHub の署名のヘッダ・none: 無し）。値は残していない
--   n         断った回数（1 分ごとの数の合計）
--   minutes   断った分の数（1 分に 1 回か、1 分に何度もかの見分けに）
--   first_at  いちばん早く断った時刻（UNIX 時刻のミリ秒）
--   last_at   いちばん遅く断った時刻（UNIX 時刻のミリ秒）
--   並びは回数の多い順。
--
-- 前提:
--   1. 記録は 1 分ごとの数にまとめてあるので、1 件ずつの時刻・順は分からない（分の中の最初と最後だけ）。
--   2. 書き込みに失敗した断り（D1 が落ちていたときなど）は数に入らない。応答は変えずに返している。
--   3. 期間を絞るときは WHERE minute >= <UNIX 時刻のミリ秒> を足す。
SELECT
  repository,
  port,
  status,
  reason,
  key_kind,
  SUM(count) AS n,
  COUNT(*) AS minutes,
  MIN(first_at) AS first_at,
  MAX(last_at) AS last_at
FROM rejected_requests
GROUP BY repository, port, status, reason, key_kind
ORDER BY repository, n DESC, port, status, reason, key_kind
