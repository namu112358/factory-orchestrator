-- 取りこぼし（director_inbox で、指揮へ渡せていない出来事の数と、いちばん古いもの）
--
-- 何が分かるか:
--   受け箱に入れたが、指揮に渡せた印（forwarded_at）がまだ無い出来事の数と、そのうちいちばん古いもの。
--   毎時の Cron が渡し直すので、いつも 0 に近く、古いものが 1 時間を超えて残っていないかを見る。
--
-- 読み方（1 行だけ返る。0 件でも 1 行）:
--   pending              渡せていない出来事の数
--   oldest_received_at   いちばん古いものを受けた時刻（UNIX 時刻のミリ秒）。0 件なら NULL
--   oldest_delivery_id   そのものの配送の ID
--   oldest_issue         その Issue の番号
--   oldest_age_ms        いちばん古いものを受けてから、この問い合わせを流した時刻までの長さ（ミリ秒）。0 件なら NULL
--
-- 前提:
--   1. 流した時刻は SQLite の now（UTC）を使うので、oldest_age_ms は流すたびに変わる。
--   2. これは「受け箱に残っているもの」だけ。Webhook が Worker に届かなかったもの（GitHub が送れなかったもの）は、
--      受け箱にも入らないので、この問い合わせでは見えない（GitHub の配送の履歴と突き合わせる別の手が要る）。
--   3. 同じ時刻のものは、配送の ID の小さい方を「いちばん古い」とする。
SELECT
  COUNT(*) AS pending,
  MIN(received_at) AS oldest_received_at,
  (
    SELECT delivery_id FROM director_inbox
    WHERE forwarded_at IS NULL
    ORDER BY received_at, delivery_id LIMIT 1
  ) AS oldest_delivery_id,
  (
    SELECT issue FROM director_inbox
    WHERE forwarded_at IS NULL
    ORDER BY received_at, delivery_id LIMIT 1
  ) AS oldest_issue,
  CAST(strftime('%s', 'now') AS INTEGER) * 1000 - MIN(received_at) AS oldest_age_ms
FROM director_inbox
WHERE forwarded_at IS NULL
