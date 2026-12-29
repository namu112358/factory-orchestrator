-- 第三者役の判定の対象になったレビューのスレッドの数（review_thread_targets。migrations/0067_review_thread_targets.sql）
--
-- 何が分かるか:
--   判定を始めたら、1 日にどれだけ AI に聞くことになるか。
--
-- 読み方（1 行 = リポジトリ・日本時間の日。新しい順）:
--   targets      対象にした数（スレッド・頭の commit・最後の返信の組）
--   threads      そのスレッドの数
--   pulls        その PR の数
--   asks         PR と頭の commit の組の数。1 つの PR の対象をまとめて 1 回で判定するときの、聞く回数の目安
--   unreplied    targets のうち、返信の無いスレッド（書き込みの権限の無い人と bot の返信だけのものも入る）
--   repeated     targets のうち、2 回め以降
SELECT
  repository,
  date(found_at / 1000, 'unixepoch', '+9 hours') AS day,
  COUNT(*) AS targets,
  COUNT(DISTINCT thread) AS threads,
  COUNT(DISTINCT pr) AS pulls,
  COUNT(DISTINCT pr || ' ' || sha) AS asks,
  SUM(last_reply = 0) AS unreplied,
  SUM(round > 1) AS repeated
FROM review_thread_targets
GROUP BY repository, day
ORDER BY day DESC, repository;
