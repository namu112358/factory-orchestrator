-- Approve 待ちの時間（Issue #122）。Approve 待ちに入ってから出るまでを、入りごとに 1 行で出す
--
-- 何が分かるか:
--   オーケストレーターが PR を Ready にしてから（PR の頭の commit で CI と Pullfrog の合否が両方通った時刻）、人の Approve を経てマージされる・
--   直しに戻る・人の番になるまで、どれだけ待ったか。
--
-- 読み方:
--   issue・pr       Issue と、Ready にした PR
--   from_turn       入る前の番（outside: 外の番で通った・human: 期限切れで人の番にした後に通って、自動で戻した）
--   entered_at      入った時刻（UTC）
--   left_at         出た時刻（UTC。まだ待っていれば NULL）
--   left_reason     出た出来事（merged: マージされた・ci-failed・review-changes: 直しに戻った・ready-failed・pr-closed など）
--   wait_minutes    待った分（まだ待っていれば NULL。今の時刻までは数えない。測るたびに値が動かないように）
--
-- 前提:
--   1. オーケストレーターが、入るたびに approval_waits に 1 行を作り、出たら同じ行に出た時刻を書く（migrations/0021_approval_waits.sql）。
--   2. 時刻は出来事の時刻（GitHub で起きた時刻。UNIX 時刻のミリ秒）。
--   3. 新しい入りから並べる。
SELECT
  repository,
  issue,
  pr,
  from_turn,
  datetime(entered_at / 1000, 'unixepoch') AS entered_at,
  datetime(left_at / 1000, 'unixepoch') AS left_at,
  left_reason,
  CASE WHEN left_at IS NULL THEN NULL ELSE ROUND((left_at - entered_at) / 60000.0, 1) END AS wait_minutes
FROM approval_waits
ORDER BY approval_waits.entered_at DESC, id;
