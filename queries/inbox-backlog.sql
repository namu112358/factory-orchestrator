-- 取りこぼし（director_inbox で、オーケストレーターへ渡せていない出来事の数と、いちばん古いもの）
--
-- 何が分かるか:
--   受け箱に入れたが、オーケストレーターに渡せた印（forwarded_at）がまだ無く、渡し直しをあきらめてもいない（skipped_at が無い）出来事の数と、
--   そのうちいちばん古いもの。毎時の Cron が渡し直すので、いつも 0 に近く、古いものが 1 時間を超えて残っていないかを見る。
--   渡し直しをあきらめた出来事（失敗が決まった回数続いて飛ばしたもの）は、別に数える。
--
-- 読み方（1 行だけ返る。0 件でも 1 行）:
--   pending              渡せていない（まだ渡し直す）出来事の数
--   retrying             そのうち、渡すのに 1 回以上失敗したものの数（attempts が 1 以上）
--   skipped              渡し直しをあきらめた出来事の数（skipped_at がある。毎時の Cron はもう渡さない）
--   oldest_received_at   pending のうち、いちばん古いものを受けた時刻（UNIX 時刻のミリ秒）。0 件なら NULL
--   oldest_delivery_id   そのものの配送の ID
--   oldest_issue         その Issue の番号
--   oldest_age_ms        いちばん古いものを受けてから、この問い合わせを流した時刻までの長さ（ミリ秒）。0 件なら NULL
--
-- 前提:
--   1. 流した時刻は SQLite の now（UTC）を使うので、oldest_age_ms は流すたびに変わる。
--   2. これは「受け箱に残っているもの」だけ。Webhook が Worker に届かなかったもの（GitHub が送れなかったもの）は、
--      受け箱にも入らないので、この問い合わせでは見えない（毎時の突き合わせが GitHub の今の姿から直す。reconcile_fixes を見る）。
--   3. 同じ時刻のものは、配送の ID の小さい方を「いちばん古い」とする。
--   4. skipped の出来事は、オーケストレーターには渡っていない。番が合っているかは、毎時の突き合わせの記録で確かめる。
--   5. 受け口は出来事をオーケストレーターへ直に渡し、受け箱に入れるのは届かなかったときだけ（Issue #249）。
--      D1 に書けない間は、渡せた印も書けないので、pending が減らない（オーケストレーターは重複として捨てる）。
WITH
-- 1 つのリポジトリだけを見るときは、scope の '*' を 'owner/name' に替える（'*' は全部。Issue #135。docs/design/repositories.md）
scope(pattern) AS (VALUES ('*')),
pending AS (
  SELECT repository, delivery_id, issue, received_at, attempts
  FROM director_inbox
  WHERE forwarded_at IS NULL AND skipped_at IS NULL AND repository GLOB (SELECT pattern FROM scope)
)
SELECT
  COUNT(*) AS pending,
  COALESCE(SUM(attempts > 0), 0) AS retrying,
  (
    SELECT COUNT(*) FROM director_inbox
    WHERE forwarded_at IS NULL AND skipped_at IS NOT NULL AND repository GLOB (SELECT pattern FROM scope)
  ) AS skipped,
  MIN(received_at) AS oldest_received_at,
  (SELECT repository FROM pending ORDER BY received_at, delivery_id LIMIT 1) AS oldest_repository,
  (SELECT delivery_id FROM pending ORDER BY received_at, delivery_id LIMIT 1) AS oldest_delivery_id,
  (SELECT issue FROM pending ORDER BY received_at, delivery_id LIMIT 1) AS oldest_issue,
  CAST(strftime('%s', 'now') AS INTEGER) * 1000 - MIN(received_at) AS oldest_age_ms
FROM pending
