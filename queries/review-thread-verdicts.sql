-- レビューのスレッドの判定の結果（review_thread_targets。migrations/0072_review_thread_judgments.sql・0074_review_thread_posts.sql）
--
-- 何が分かるか:
--   第三者役が、どちら（Routine・Claude API）で、何と判定し、GitHub に書けたか。できなかったものは、なぜか。
--
-- 読み方（1 行 = リポジトリ・日本時間の日・状態・判定・判定した側・できなかった理由・書いた段階・書いた判定。新しい順）:
--   state        found（まだ頼んでいない）・asked（答えを待っている）・judged（判定した）・undecided（判定できなかった）・
--                moved（判定の前に、頭の commit か返信が替わったか、スレッドが閉じた）
--   post         waiting・replied（返信した。まだ閉じていない）・written（書き終えた）・shadow（影なので書かなかった）・
--                moved（書く前に替わった）・failed（書けなかった。failure が reply-failed か close-failed）
--   posted       返信した判定（3 回めの instruct は human になる）
--   threads      その数
--   minutes      対象にしてから、最後に動く（書いた判定は、書き終える）までの平均の分
--
-- 理由の文は review_thread_judgments にある。非公開のリポジトリのコードが混ざりうるので、公開の場所に貼らない。
SELECT
  repository,
  date(found_at / 1000, 'unixepoch', '+9 hours') AS day,
  state,
  verdict,
  judged_by,
  failure,
  post,
  posted,
  COUNT(*) AS threads,
  CAST(ROUND(AVG(updated_at - found_at) / 60000.0) AS INTEGER) AS minutes
FROM review_thread_targets
GROUP BY repository, day, state, verdict, judged_by, failure, post, posted
ORDER BY day DESC, repository, state, verdict, judged_by, failure, post, posted;
