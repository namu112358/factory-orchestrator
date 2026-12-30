-- レビューのスレッドの判定の結果（review_thread_targets。migrations/0072_review_thread_judgments.sql）
--
-- 何が分かるか:
--   第三者役が、どちら（Routine・Claude API）で、何と判定したか。判定できなかったものは、なぜか。
--
-- 読み方（1 行 = リポジトリ・日本時間の日・状態・判定・判定した側・できなかった理由。新しい順）:
--   state        found（まだ頼んでいない）・asked（答えを待っている）・judged（判定した）・undecided（判定できなかった）・
--                moved（判定の前に、頭の commit か返信が替わったか、スレッドが閉じた）
--   threads      その数
--   minutes      対象にしてから、その状態になるまでの平均の分
--
-- 理由の文は review_thread_judgments にある。非公開のリポジトリのコードが混ざりうるので、公開の場所に貼らない。
SELECT
  repository,
  date(found_at / 1000, 'unixepoch', '+9 hours') AS day,
  state,
  verdict,
  judged_by,
  failure,
  COUNT(*) AS threads,
  CAST(ROUND(AVG(updated_at - found_at) / 60000.0) AS INTEGER) AS minutes
FROM review_thread_targets
GROUP BY repository, day, state, verdict, judged_by, failure
ORDER BY day DESC, repository, state, verdict, judged_by, failure;
